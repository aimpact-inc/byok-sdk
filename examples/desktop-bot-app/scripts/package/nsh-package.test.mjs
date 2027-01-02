import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { sdkNativeAssetTargets, sdkPackagingAssetLayout } from '@byok-sdk/worker';
import { appImageRuntimeLayout, verifyAppImagePrefix } from './appimage-runtime.mjs';
import { buildHostExecutable, copyGenUiHostWasm, GEN_UI_HOST_WASM, hostLicenseInventory, injectSeaExecutable, probeSeaStageAccess, stripAuthenticodeSignature } from './bundle-host.mjs';
import { appImageRuntimeNotice, licenseReport } from './license-gate.mjs';
import { deriveDeterministicMachoUuid, readMachoLcUuids, rewriteMachoLcUuid, rewriteMachoLcUuidFile } from './macho-uuid.mjs';
import { auditAppImageRuntime, auditLinuxLinks, buildAppImage, buildDeb, stageLinuxInstall, verifyLinuxMetadata } from './nsh-linux.mjs';
import { movePackageDirectory, packageLayout, runDesktopPackage } from './nsh-package.mjs';
import { runHostRelay, verifyHostIgnoresNodeOptions } from './nsh-package-host-smoke.mjs';
import { finishMac, finishWindows, injectHost, verifyKoffi } from './nsh-sign.mjs';
import { noticesText } from './notices.mjs';

const { it, afterEach } = await (process.env.VITEST ? import('vitest') : import('node:test'));
const temp = [];
const appConfig = { name: 'BYOK Bots', id: 'io.byok-sdk.byok-desktop-bots', version: '0.1.0' };
const { native } = sdkPackagingAssetLayout;
const sdkPin = sdkNativeAssetTargets['win32-x64'];

function scratch() {
  const dir = mkdtempSync(path.join(tmpdir(), 'byok-nsh-package-'));
  temp.push(dir);
  return dir;
}

afterEach(() => { for (const dir of temp.splice(0)) rmSync(dir, { recursive: true, force: true }); });

it('keeps the updater project through crate notices and removes it on either assembly outcome', async () => {
  const root = scratch();
  const args = process.platform === 'linux' ? ['--runtime-file', 'fixture', '--runtime-notice', 'fixture'] : [];
  const licenseFile = path.join(root, 'NODE-LICENSE');
  writeFileSync(licenseFile, 'Node fixture license');
  const config = { ...appConfig, updater: { url: 'https://example.test/latest.json', publicKey: 'fixture' } };
  for (const fail of [false, true]) {
    let project;
    const assemblyFailure = new Error('fixture assembly failed after reading notices');
    const packageRun = runDesktopPackage(args, {
      root,
      readConfig: () => config,
      async packageShell({ project: dir }) {
        project = dir;
        const where = path.join(dir, 'ext', 'byok-nsh-adapter');
        mkdirSync(where, { recursive: true });
        writeFileSync(path.join(where, 'LICENSE'), 'Adapter fixture license');
        return [{ name: 'byok-nsh-adapter', version: '0.1.0', license: 'MIT', where }];
      },
      async assemblePackage({ packageShell }) {
        const crates = await packageShell({ config });
        const notices = noticesText({
          root, packages: [], node: { version: 'fixture', licenseFile }, firstParty: [],
          nsh: { crates, embedded: [], systemLibraries: [] },
        });
        assert.match(notices, /Adapter fixture license/);
        if (fail) throw assemblyFailure;
      },
    });
    if (fail) await assert.rejects(packageRun, error => error === assemblyFailure);
    else await packageRun;
    assert.equal(path.dirname(project), root);
    assert.equal(existsSync(project), false);
  }
});

it('retries just the Windows directory moves and publishes the same files together', async () => {
  const root = scratch();
  const shell = path.join(root, 'shell', appConfig.name);
  const out = path.join(root, 'out');
  const output = path.join(root, 'package');
  mkdirSync(shell, { recursive: true });
  mkdirSync(out);
  const runner = `${appConfig.name}.exe`;
  const installer = `${appConfig.name}-setup.exe`;
  writeFileSync(path.join(shell, runner), 'signed runner');
  writeFileSync(path.join(out, installer), 'signed installer');
  for (const [from, to, code] of [[shell, path.join(out, appConfig.name), 'EPERM'], [out, output, 'EBUSY']]) {
    const delays = [];
    let attempts = 0;
    await movePackageDirectory('win32', from, to, (source, destination) => {
      assert.deepEqual([source, destination], [from, to]);
      assert.equal(existsSync(output), false);
      if (++attempts === 1) throw Object.assign(new Error(code), { code });
      renameSync(source, destination);
    }, ms => delays.push(ms));
    assert.deepEqual(delays, [100]);
    assert.equal(attempts, 2);
    assert.equal(existsSync(from), false);
  }
  assert.equal(readFileSync(path.join(output, appConfig.name, runner), 'utf8'), 'signed runner');
  assert.equal(readFileSync(path.join(output, installer), 'utf8'), 'signed installer');
});

it('surfaces the final Windows rename error on persistent denial and never retries other errors or platforms', async () => {
  const from = scratch();
  const to = path.join(scratch(), 'output');
  for (const [platform, code] of [['win32', 'EPERM'], ['win32', 'EXDEV'], ['win32', 'EEXIST'], ['win32', 'ENOENT'],
    ['darwin', 'EPERM'], ['linux', 'EBUSY']]) {
    const delays = [];
    let lastError;
    let attempts = 0;
    await assert.rejects(movePackageDirectory(platform, from, to, () => {
      lastError = Object.assign(new Error(`rename attempt ${++attempts}`), { code, path: from, dest: to });
      throw lastError;
    }, ms => delays.push(ms)), error => error === lastError);
    assert.deepEqual(delays, platform === 'win32' && code === 'EPERM' ? [100, 200, 300, 400, 500] : []);
    assert.equal(attempts, delays.length + 1);
    assert.ok(existsSync(from) && !existsSync(to));
  }
});

it('leaves competing output alone before and during a retry', async () => {
  const from = scratch();
  const denied = Object.assign(new Error('rename denied'), { code: 'EPERM' });
  for (const occupied of [true, false]) {
    const to = path.join(scratch(), 'output');
    if (occupied) mkdirSync(to);
    let attempts = 0;
    await assert.rejects(movePackageDirectory('win32', from, to, () => {
      attempts++;
      throw denied;
    }, () => mkdirSync(to)), error => error === denied);
    assert.equal(attempts, 1);
    assert.ok(existsSync(from) && existsSync(to));
  }
});

it('strips Windows Authenticode signatures in memory without mutating the input image', () => {
  const peOffset = 0x80;
  const securityOffset = peOffset + 24 + 112 + 4 * 8;
  const bodyLength = 0x200;
  const signature = Buffer.from('CERTDATA');
  const signed = Buffer.alloc(bodyLength + signature.length);
  signed.writeUInt32LE(peOffset, 0x3c);
  signed.write('PE\0\0', peOffset, 'latin1');
  signed.writeUInt16LE(0x20b, peOffset + 24);
  signed.writeUInt32LE(bodyLength, securityOffset);
  signed.writeUInt32LE(signature.length, securityOffset + 4);
  signature.copy(signed, bodyLength);

  const stripped = stripAuthenticodeSignature(signed, 'node.exe');
  assert.equal(stripped.length, bodyLength);
  assert.equal(stripped.readUInt32LE(securityOffset), 0);
  assert.equal(stripped.readUInt32LE(securityOffset + 4), 0);
  assert.equal(signed.readUInt32LE(securityOffset), bodyLength);
  assert.equal(stripAuthenticodeSignature(stripped, 'node.exe'), stripped);

  assert.throws(() => stripAuthenticodeSignature(Buffer.from('not-pe'), 'bad.exe'), /not a PE image/);
  const trailing = Buffer.concat([signed, Buffer.from([1])]);
  assert.throws(() => stripAuthenticodeSignature(trailing, 'trailing.exe'), /not at the end of the file/);
});

it('stages each Windows SEA attempt under a fresh non-.exe path, survives multi-retry lock/truncation, and publishes atomically', async () => {
  const out = scratch();
  const executable = path.join(out, 'host.exe');
  const bundle = path.join(out, 'host.cjs');
  const baseExecutable = path.join(out, 'node-unsigned');
  const seaBytes = Buffer.from('built-sea-executable-bytes');
  const delays = [];
  const renameDelays = [];
  const stagedPaths = [];
  let configAttempts = 0;
  let buildAttempts = 0;
  let renameAttempts = 0;

  await injectSeaExecutable({
    platform: 'win32',
    node: '/fake/node',
    bundle,
    baseExecutable,
    executable,
    writeConfig(file, text) {
      if (++configAttempts === 2) throw Object.assign(new Error('stage busy'), { code: 'EBUSY' });
      writeFileSync(file, text);
    },
    async buildSea(nodeBin, configFile, staged) {
      assert.equal(nodeBin, '/fake/node');
      const cfg = JSON.parse(readFileSync(configFile, 'utf8'));
      assert.deepEqual(cfg, {
        main: bundle,
        output: staged,
        executable: baseExecutable,
        disableExperimentalSEAWarning: true,
        execArgvExtension: 'none',
      });
      stagedPaths.push(staged);
      assert.notEqual(path.extname(staged).toLowerCase(), '.exe');
      assert.match(path.basename(staged), /^host\.sea-stage-\d+$/);
      assert.equal(path.dirname(path.dirname(staged)), out);
      assert.equal(existsSync(executable), false);
      if (++buildAttempts === 1) {
        writeFileSync(staged, Buffer.alloc(0));
        throw new Error(`Error: Couldn't write output executable: ${staged}: resource busy or locked`);
      }
      writeFileSync(staged, seaBytes);
    },
    // Persistent EBUSY across attempts must not stop retry 2 or feed the truncated file to retry 3.
    probe: () => ({ writable: false, code: 'EBUSY' }),
    wait: ms => delays.push(ms),
    move: (platform, from, to) => movePackageDirectory(platform, from, to, (source, destination) => {
      if (++renameAttempts === 1) throw Object.assign(new Error('rename denied'), { code: 'EPERM' });
      renameSync(source, destination);
    }, ms => renameDelays.push(ms)),
  });

  assert.equal(configAttempts, 3);
  assert.equal(buildAttempts, 2);
  assert.equal(new Set(stagedPaths).size, 2);
  assert.deepEqual(delays, [250, 500]);
  assert.equal(renameAttempts, 2);
  assert.deepEqual(renameDelays, [100]);
  assert.deepEqual(readFileSync(executable), seaBytes);
  assert.deepEqual(readdirSync(out), ['host.exe']);
  // Verify default probeSeaStageAccess reports writable and real size on an accessible file.
  assert.deepEqual(probeSeaStageAccess(executable), { writable: true, size: seaBytes.length });

  // macOS: --build-sea preserves a read-only 0555 source mode; injectSeaExecutable restores 0755 before LC_UUID rewrite and ad-hoc sign.
  const macOut = scratch();
  const macExec = path.join(macOut, 'host');
  const macEvents = [];
  await injectSeaExecutable({
    platform: 'darwin',
    node: '/fake/node',
    bundle,
    executable: macExec,
    async buildSea(_node, configFile, staged) {
      const cfg = JSON.parse(readFileSync(configFile, 'utf8'));
      assert.deepEqual(cfg, {
        main: bundle,
        output: staged,
        disableExperimentalSEAWarning: true,
        execArgvExtension: 'none',
      });
      writeFileSync(staged, seaBytes, { mode: 0o555 });
      macEvents.push('buildSea');
    },
    signMacAdhoc(staged) {
      if (process.platform !== 'win32') assert.equal(statSync(staged).mode & 0o777, 0o755);
      macEvents.push('signMacAdhoc');
    },
    move: async (_platform, from, to) => {
      macEvents.push('move');
      renameSync(from, to);
    },
  });
  assert.deepEqual(macEvents, ['buildSea', 'signMacAdhoc', 'move']);
  assert.deepEqual(readFileSync(macExec), seaBytes);
});

it('surfaces Windows SEA stage probe diagnostics on persistent or non-retryable errors and never retries other errors or platforms', async () => {
  const bundle = '/fake/host.cjs';

  // Persistent Windows write denial exhausts 5 retries and surfaces the probe errno.
  const persistentOut = scratch();
  const persistentDelays = [];
  let persistentAttempts = 0;
  await assert.rejects(injectSeaExecutable({
    platform: 'win32',
    node: '/fake/node',
    bundle,
    executable: path.join(persistentOut, 'host.exe'),
    async buildSea(_node, _config, staged) {
      persistentAttempts++;
      throw new Error(`Error: Couldn't write output executable: ${staged}: operation not permitted`);
    },
    probe: () => ({ writable: false, code: 'EPERM' }),
    wait: ms => persistentDelays.push(ms),
  }), error => /Couldn't write output executable.*host\.exe.*code=EPERM.*attempts=6/.test(error.message) && error.cause?.message.includes("Couldn't write output executable"));
  assert.equal(persistentAttempts, 6);
  assert.deepEqual(persistentDelays, [250, 500, 750, 1000, 1250]);
  assert.deepEqual(readdirSync(persistentOut), []);

  // Non-retryable probe code (e.g. ENOENT after quarantine) fails closed on attempt 1.
  const missingOut = scratch();
  const missingDelays = [];
  let missingAttempts = 0;
  await assert.rejects(injectSeaExecutable({
    platform: 'win32',
    node: '/fake/node',
    bundle,
    executable: path.join(missingOut, 'host.exe'),
    async buildSea(_node, _config, staged) {
      missingAttempts++;
      throw new Error(`Error: Couldn't write output executable: ${staged}: no such file or directory`);
    },
    probe: () => ({ writable: false, code: 'ENOENT' }),
    wait: ms => missingDelays.push(ms),
  }), /code=ENOENT.*attempts=1/);
  assert.equal(missingAttempts, 1);
  assert.deepEqual(missingDelays, []);

  // Other --build-sea errors and non-Windows platforms never retry.
  for (const [platform, message] of [
    ['win32', 'sentinel NODE_SEA_FUSE not found'],
    ['darwin', "Couldn't write output executable"],
    ['linux', "Couldn't write output executable"],
  ]) {
    const out = scratch();
    const delays = [];
    let attempts = 0;
    await assert.rejects(injectSeaExecutable({
      platform,
      node: '/fake/node',
      bundle,
      executable: path.join(out, platform === 'win32' ? 'host.exe' : 'host'),
      async buildSea(_node, configFile, staged) {
        attempts++;
        const cfg = JSON.parse(readFileSync(configFile, 'utf8'));
        assert.equal(cfg.executable, undefined);
        assert.equal(cfg.execArgvExtension, 'none');
        if (platform !== 'win32') assert.equal(path.basename(staged), 'host');
        throw new Error(message);
      },
      signMacAdhoc: () => {},
      wait: ms => delays.push(ms),
    }), new RegExp(message));
    assert.equal(attempts, 1);
    assert.deepEqual(delays, []);
    assert.deepEqual(readdirSync(out), []);
  }
});

it('rejects a Host binary that honours NODE_OPTIONS or --node-options and passes when both are ignored', async () => {
  const dir = scratch();
  const relayScript = path.join(dir, 'relay-fixture.mjs');
  writeFileSync(relayScript, [
    "import { connect } from 'node:net';",
    'const socket = connect(process.env.BYOK_ACP_PIPE);',
    'socket.on("connect", () => {',
    '  socket.write(JSON.stringify({ nonce: process.env.BYOK_ACP_NONCE, args: process.argv.slice(2) }) + "\\n");',
    '  process.stdin.pipe(socket).pipe(process.stdout);',
    '  socket.on("close", () => process.stdin.destroy());',
    '});',
  ].join('\n'));

  // Negative controls against real Node (which honours NODE_OPTIONS like a default SEA with execArgvExtension: "env").
  await assert.rejects(
    verifyHostIgnoresNodeOptions({ executable: process.execPath, prefixArgs: [relayScript], cwd: dir }),
    /packaged Host honoured NODE_OPTIONS=--inspect/,
  );
  await assert.rejects(
    runHostRelay({
      executable: process.execPath,
      prefixArgs: [relayScript],
      cwd: dir,
      env: { ...process.env, NODE_OPTIONS: '--byok-invalid-node-option' },
    }),
    /did not run as the relay \(exit 9\)/,
  );

  // Positive control: a hardened SEA (execArgvExtension: "none") ignores NODE_OPTIONS and passes --node-options to argv.
  const seen = [];
  await verifyHostIgnoresNodeOptions({
    executable: process.execPath,
    prefixArgs: [relayScript],
    cwd: dir,
    spawnProcess(command, args, options) {
      seen.push({ args: args.slice(1), nodeOptions: options.env.NODE_OPTIONS });
      const { NODE_OPTIONS: _ignored, ...cleanEnv } = options.env;
      return spawn(command, args, { ...options, env: cleanEnv });
    },
  });
  assert.deepEqual(seen, [
    { args: ['agent', 'stdio'], nodeOptions: '--inspect' },
    { args: ['--node-options=--inspect', 'agent', 'stdio'], nodeOptions: '--byok-invalid-node-option' },
  ]);

  // Negative control: execArgvExtension: "cli" ignores NODE_OPTIONS but consumes --node-options from argv.
  await assert.rejects(
    verifyHostIgnoresNodeOptions({
      executable: process.execPath,
      prefixArgs: [relayScript],
      cwd: dir,
      spawnProcess(command, args, options) {
        const { NODE_OPTIONS: _ignored, ...cleanEnv } = options.env;
        const cliOption = args.find(arg => arg.startsWith('--node-options='));
        const forwardedArgs = args.filter(arg => !arg.startsWith('--node-options='));
        const env = cliOption ? { ...cleanEnv, NODE_OPTIONS: cliOption.slice('--node-options='.length) } : cleanEnv;
        return spawn(command, forwardedArgs, { ...options, env });
      },
    }),
    /--node-options=--inspect|packaged Host honoured/,
  );
});

it('uses the NSH layout and signs Mac code inside out before notarizing and stapling both app and DMG', async () => {
  const root = scratch();
  const { app, resources } = packageLayout('darwin', appConfig, root);
  const host = path.join(resources, 'host');
  const dmg = path.join(root, 'BYOK Bots.dmg');
  const dmgRoot = path.join(root, 'dmg');
  const appZip = path.join(root, 'BYOK Bots.app.zip');
  const calls = [], waits = [];
  const signing = { identity: 'Developer ID Application: Test (ABCDE12345)', notaryProfile: 'test-profile' };
  const stapleTries = new Map();
  const run = (tool, args) => {
    calls.push([tool, ...args]);
    if (tool === 'ditto' && args[0] === '-c') writeFileSync(appZip, 'zip');
    if (tool === 'ditto' && args[0] === app) assert.equal(existsSync(appZip), false, 'notary zip must be removed before building DMG');
    if (args[0] === 'notarytool') return JSON.stringify({ status: 'Accepted', id: 'fixture' });
    if (args[0] === 'stapler' && args[1] === 'staple') {
      const target = args[2];
      const count = (stapleTries.get(target) ?? 0) + 1;
      stapleTries.set(target, count);
      if (count === 1) throw new Error('ticket is propagating');
    }
  };
  await finishMac({ app, host, dmg, dmgRoot, appZip, signing, run, sleep: ms => waits.push(ms) });
  assert.equal(existsSync(appZip), false);
  const signingCommands = calls.filter(call => call[0] === 'codesign' && call.includes('--sign'));
  assert.deepEqual(signingCommands.map(call => call.at(-1)), [path.join(host, 'host'),
    ...sdkNativeAssetTargets.darwin.files.filter(file => !file.endsWith('.json')).map(file => path.join(host, native, file)), app, dmg]);
  assert.ok(signingCommands.every(call => !call.includes('--deep')));
  const plist = signingCommands[0][signingCommands[0].indexOf('--entitlements') + 1];
  assert.match(readFileSync(plist, 'utf8'), /com\.apple\.security\.cs\.allow-jit/);
  assert.deepEqual(waits, [15_000, 15_000]);
  assert.deepEqual(calls.slice(4), [
    ['codesign', '--verify', '--deep', '--strict', app],
    ['ditto', '-c', '-k', '--keepParent', app, appZip],
    ['xcrun', 'notarytool', 'submit', appZip, '--keychain-profile', signing.notaryProfile, '--wait', '--output-format', 'json'],
    ['xcrun', 'stapler', 'staple', app],
    ['xcrun', 'stapler', 'staple', app],
    ['xcrun', 'stapler', 'validate', app],
    ['codesign', '--verify', '--deep', '--strict', app],
    ['spctl', '-a', '-vv', app],
    ['ditto', app, path.join(dmgRoot, path.basename(app))],
    ['ln', '-s', '/Applications', path.join(dmgRoot, 'Applications')],
    ['hdiutil', 'create', '-fs', 'HFS+', '-format', 'UDZO', '-volname', appConfig.name, '-srcfolder', dmgRoot, dmg],
    ['codesign', '--sign', signing.identity, '--timestamp', dmg],
    ['xcrun', 'notarytool', 'submit', dmg, '--keychain-profile', signing.notaryProfile, '--wait', '--output-format', 'json'],
    ['xcrun', 'stapler', 'staple', dmg],
    ['xcrun', 'stapler', 'staple', dmg],
    ['xcrun', 'stapler', 'validate', dmg],
    ['codesign', '--verify', '--strict', dmg],
    ['spctl', '-a', '-vv', '-t', 'open', '--context', 'context:primary-signature', dmg],
  ]);

  const rejectedCalls = [];
  await assert.rejects(finishMac({
    app, host, dmg, dmgRoot: path.join(root, 'dmg-rejected'), appZip, signing,
    run(tool, args) {
      rejectedCalls.push([tool, ...args]);
      if (tool === 'ditto' && args[0] === '-c') writeFileSync(appZip, 'zip');
      if (args[0] === 'notarytool') return JSON.stringify({ status: 'Invalid', id: 'bad-app' });
    },
    sleep: () => {},
  }), /Notarization bad-app \(BYOK Bots\.app\) returned Invalid/);
  assert.equal(existsSync(appZip), false);
  assert.equal(existsSync(path.join(root, 'dmg-rejected')), false);
  assert.ok(rejectedCalls.every(call => call[0] !== 'hdiutil'));

  const adhocCalls = [];
  const adhocDmgRoot = path.join(root, 'dmg-adhoc');
  await finishMac({ app, host, dmg, dmgRoot: adhocDmgRoot, run: (tool, args) => adhocCalls.push([tool, ...args]) });
  assert.deepEqual(adhocCalls.slice(4), [
    ['codesign', '--verify', '--deep', '--strict', app],
    ['ditto', app, path.join(adhocDmgRoot, path.basename(app))],
    ['ln', '-s', '/Applications', path.join(adhocDmgRoot, 'Applications')],
    ['hdiutil', 'create', '-fs', 'HFS+', '-format', 'UDZO', '-volname', appConfig.name, '-srcfolder', adhocDmgRoot, dmg],
  ]);
});

function koffiFixture(root) {
  const stage = path.join(root, 'host');
  const file = path.join(native, 'win32-x64', 'koffi.node');
  const data = 'pinned native module';
  const pin = { ...sdkPin, sha256: createHash('sha256').update(data).digest('hex') };
  mkdirSync(path.join(stage, path.dirname(file)), { recursive: true });
  writeFileSync(path.join(stage, file), data);
  writeFileSync(path.join(stage, native, 'manifest.json'), JSON.stringify({ version: 1, target: 'win32-x64',
    sha256: pin.sha256, archiveIntegrity: pin.integrity, package: pin.package, packageVersion: pin.version }));
  return { stage, file, data, verify: host => verifyKoffi(host, pin) };
}

it('rejects a changed Koffi before injection and before compiling the signed installer', () => {
  const root = scratch();
  const { stage, file, data, verify } = koffiFixture(root);
  const { resources, runner } = packageLayout('win32', appConfig, root);
  writeFileSync(path.join(stage, file), 'mutated');
  assert.throws(() => injectHost({ stage, resources, notices: '', verify }), /koffi\.node SHA-256 mismatch/);
  assert.equal(existsSync(resources), false);

  writeFileSync(path.join(stage, file), data);
  const host = injectHost({ stage, resources, notices: 'notices', verify });
  assert.equal(readFileSync(path.join(host, file), 'utf8'), data);
  const installer = path.join(root, 'BYOK Bots-setup.exe');
  const recipe = path.join(root, 'BYOK Bots.iss');
  const signing = { thumbprint: 'fixture', timestamp: 'https://timestamp.example.test' };
  const calls = [];
  const run = (tool, args) => calls.push([tool, ...args]);
  finishWindows({ runner, host, installer, recipe, signing, verify, run });
  assert.deepEqual(calls.map(call => call.slice(0, 2)), [
    ['signtool.exe', 'sign'], ['signtool.exe', 'verify'], ['signtool.exe', 'sign'], ['signtool.exe', 'verify'],
    ['signtool.exe', 'sign'], ['signtool.exe', 'verify'], ['ISCC.exe', '/Q'], ['signtool.exe', 'sign'], ['signtool.exe', 'verify'],
  ]);
  assert.ok(calls.filter(call => call[1] === 'verify').every(call => call[2] === '/pa'));
  assert.ok(calls.filter(call => call[1] === 'sign').every(call => call.includes(signing.timestamp)));
  assert.ok(calls.every(call => !call.some(arg => arg.endsWith('.node'))));
  assert.throws(() => finishWindows({ runner, host, installer, recipe, signing, verify, run(tool, args) {
    assert.equal(tool, 'signtool.exe', 'Koffi drift should stop before invoking ISCC');
    if (args[0] === 'sign') writeFileSync(path.join(host, file), 'mutated while signing');
  } }), /koffi\.node SHA-256 mismatch/);
});

it('verifies Windows smoke signatures and preserves the SDK pin without a timestamp service', () => {
  const root = scratch();
  const { stage, verify } = koffiFixture(root);
  const { resources, runner } = packageLayout('win32', appConfig, root);
  const host = injectHost({ stage, resources, notices: '', verify });
  const installer = path.join(root, 'BYOK Bots-setup.exe');
  const calls = [];
  finishWindows({ runner, host, recipe: path.join(root, 'BYOK Bots.iss'), installer,
    signing: { thumbprint: 'smoke' }, run: (tool, args) => calls.push([tool, ...args]), verify });
  assert.deepEqual(calls.at(-2), ['signtool.exe', 'sign', '/sha1', 'smoke', '/fd', 'SHA256', installer]);
  assert.deepEqual(calls.at(-1), ['signtool.exe', 'verify', '/pa', installer]);
});

const neededEntries = sonames => sonames.map(name => ` 0x01 (NEEDED) Shared library: [${name}]`).join('\n');

it('checks Linux desktop/icon metadata and projects reviewed system dependencies into the deb', () => {
  const root = scratch();
  const { id } = appConfig;
  const desktop = path.join(root, `${id}.desktop`);
  const icon = path.join(root, `${id}.png`);
  const executable = 'BYOKBots';
  const entry = `[Desktop Entry]\nType=Application\nExec=${executable}\nIcon=${id}\n`;
  writeFileSync(desktop, entry);
  const png = Buffer.alloc(33);
  png.write('89504e470d0a1a0a0000000d494844520000010000000100', 'hex');
  writeFileSync(icon, png);
  verifyLinuxMetadata({ desktop, icon, id, executable });
  writeFileSync(desktop, entry.replace(`Icon=${id}`, 'Icon=other'));
  assert.throws(() => verifyLinuxMetadata({ desktop, icon, id, executable }), /missing Icon=/);
  writeFileSync(desktop, entry);
  writeFileSync(icon, 'not a PNG');
  assert.throws(() => verifyLinuxMetadata({ desktop, icon, id, executable }), /256 x 256 PNG/);

  const runAudit = names => () => neededEntries(names);
  const sonames = ['libgtk-4.so.1', 'libc.so.6', 'libglib-2.0.so.0', 'libgstreamer-1.0.so.0', 'libgstapp-1.0.so.0'];
  const systemLibraries = auditLinuxLinks(['runner', 'host'], runAudit(sonames));
  assert.throws(() => auditLinuxLinks(['runner'], runAudit([...sonames, 'libunreviewed.so.1'])), /unreviewed ELF dependencies: libunreviewed/);
  const output = path.join(root, 'out.deb');
  const depField = 'libgtk-4-1 (>= 4.14), libc6 (>= 2.39), libglib2.0-0t64, libgstreamer1.0-0, libgstreamer-plugins-base1.0-0, libsecret-tools';
  buildDeb({ stage: root, output, app: appConfig, packageName: 'byok-desktop-bots', systemLibraries, run(tool, args) {
    assert.equal(tool, 'dpkg-deb');
    if (args[0] === '--build') {
      const control = readFileSync(path.join(root, 'DEBIAN', 'control'), 'utf8');
      assert.ok(control.includes(`\nDepends: ${depField}\n`));
      assert.match(control, /^Suggests: gnome-shell-extension-appindicator$/m);
      assert.doesNotMatch(control, /^Recommends:/m);
      return '';
    }
    if (args.at(-1) === 'Depends') return depField;
    assert.equal(args.at(-1), 'Suggests');
    return 'gnome-shell-extension-appindicator';
  } });
});

function runtimeFixture({ digest = false, pie = false } = {}) {
  const bytes = Buffer.alloc(66_048);
  Buffer.from([127, 69, 76, 70, 2, 1, 1, 0, 65, 73, 2]).copy(bytes);
  bytes.writeUInt16LE(pie ? 3 : 2, 16); // ET_DYN for static PIE, otherwise ET_EXEC.
  bytes.writeUInt16LE(62, 18); // EM_X86_64
  bytes.writeBigUInt64LE(64n, 32);
  bytes.writeUInt16LE(64, 52);
  bytes.writeUInt16LE(56, 54);
  bytes.writeUInt16LE(4, 56);
  bytes.writeUInt32LE(1, 64); // Executable PT_LOAD, file range [0, 336).
  bytes.writeUInt32LE(5, 68); // PF_R | PF_X
  bytes.writeBigUInt64LE(336n, 96);
  if (pie) {
    bytes.writeUInt32LE(2, 176); // PT_DYNAMIC, inside the writable load segment.
    bytes.writeBigUInt64LE(384n, 184);
    bytes.writeBigUInt64LE(32n, 208);
  }
  bytes.writeUInt32LE(1, 232); // Writable PT_LOAD containing .digest_md5.
  bytes.writeUInt32LE(6, 236); // PF_R | PF_W
  bytes.writeBigUInt64LE(384n, 240);
  bytes.writeBigUInt64LE(BigInt(bytes.length - 384), 264);
  if (!digest) return bytes;

  const names = '\0.shstrtab\0.digest_md5\0.sha256_sig\0.sig_key\0';
  bytes.write(names, 448);
  const sections = 512;
  bytes.writeBigUInt64LE(BigInt(sections), 40);
  bytes.writeUInt16LE(64, 58);
  bytes.writeUInt16LE(5, 60);
  bytes.writeUInt16LE(1, 62);
  for (const [index, name, position, size] of [
    [1, '.shstrtab', 448, names.length], [2, '.digest_md5', 65_600, 16], [3, '.sha256_sig', 65_632, 32], [4, '.sig_key', 65_664, 32],
  ]) {
    const entry = sections + index * 64;
    bytes.writeUInt32LE(names.indexOf(name), entry);
    bytes.writeUInt32LE(index === 1 ? 3 : 1, entry + 4);
    bytes.writeBigUInt64LE(index === 1 ? 0n : 3n, entry + 8); // SHF_WRITE | SHF_ALLOC for runtime metadata.
    bytes.writeBigUInt64LE(BigInt(position), entry + 24);
    bytes.writeBigUInt64LE(BigInt(size), entry + 32);
  }
  bytes.fill(5, 65_632, 65_696);
  return bytes;
}

it('requires both AppImage runtime inputs before running tools', () => {
  const run = () => { throw new Error('missing runtime must stop before running tools'); };
  assert.throws(() => buildAppImage({ run }), /requires an explicit --runtime-file/);
  const dir = scratch();
  const runtime = path.join(dir, 'runtime');
  assert.throws(() => buildAppImage({ runtime, run }), /requires --runtime-notice/);
  const emptyNotice = path.join(dir, 'empty-notice');
  writeFileSync(emptyNotice, ' \n');
  assert.throws(() => buildAppImage({ runtime, runtimeNotice: emptyNotice, run }), /runtime notice is empty/);
});

it('admits static AppImage runtimes and rejects DT_NEEDED or redirected library lookups', () => {
  const runtime = path.join(scratch(), 'runtime');
  const bytes = runtimeFixture();
  writeFileSync(runtime, bytes);
  const audit = dynamic => auditAppImageRuntime(runtime, () => dynamic);
  assert.deepEqual(audit('There is no dynamic section in this file.'), { bytes, digestRange: undefined });
  assert.throws(() => audit(neededEntries(['libfuse3.so.3'])), /must have no DT_NEEDED/);
  assert.throws(() => audit(' (RUNPATH) Library runpath: [/opt/foreign]'), /must not redirect system library lookups/);
});

it('checks the AppImage runtime executable type, x86-64 architecture, interpreter, and Type 2 marker', () => {
  const runtime = path.join(scratch(), 'runtime');
  for (const [offset, value, reason] of [
    [18, 183, /must target x86-64/], [120, 3, /must have no PT_INTERP/],
    [8, 0, /Type 2 marker/], [16, 1, /must be an ELF executable/],
  ]) {
    const bytes = runtimeFixture();
    bytes.writeUInt16LE(value, offset);
    writeFileSync(runtime, bytes);
    assert.throws(() => auditAppImageRuntime(runtime, () => ''), reason);
  }
  const pie = runtimeFixture({ pie: true });
  writeFileSync(runtime, pie);
  assert.throws(() => auditAppImageRuntime(runtime, () => ''), /not a shared object/);
  assert.deepEqual(auditAppImageRuntime(runtime, () => ' (FLAGS_1) Flags: NOW PIE').bytes, pie);
});

it('permits the writable non-executable AppImage digest stamp and rejects every other prefix mutation', () => {
  const image = path.join(scratch(), 'out.AppImage');
  const payload = Buffer.from('SquashFS fixture payload');
  const bytes = runtimeFixture({ digest: true, pie: true });
  const { digestRange } = appImageRuntimeLayout(bytes);
  assert.deepEqual(digestRange, [65_600, 65_616]);
  const stamped = Buffer.concat([bytes, payload]);
  stamped.fill(0x76, ...digestRange);
  writeFileSync(image, stamped);
  verifyAppImagePrefix(image, bytes, digestRange);

  // Exercise the ELF header, executable segment, PT_DYNAMIC, signature, and key separately.
  for (const offset of [18, 292, 400, 65_632, 65_664]) {
    const mutated = Buffer.from(stamped);
    mutated[offset] ^= 1;
    writeFileSync(image, mutated);
    assert.throws(() => verifyAppImagePrefix(image, bytes, digestRange), /prefix differs/);
  }
  const plain = runtimeFixture();
  const plainImage = Buffer.concat([plain, payload]);
  writeFileSync(image, plainImage);
  verifyAppImagePrefix(image, plain, appImageRuntimeLayout(plain).digestRange);
  plainImage[65_600] ^= 1;
  writeFileSync(image, plainImage);
  assert.throws(() => verifyAppImagePrefix(image, plain, appImageRuntimeLayout(plain).digestRange), /prefix differs/);
});

it('refuses an AppImage digest section that is executable, incorrectly sized, or overlaps protected ranges', () => {
  const digestHeader = 512 + 2 * 64;
  for (const [offset, value, reason] of [
    [8, 7n, /must be non-executable/], [32, 17n, /must be 16 bytes/],
    [24, 40n, /overlaps ELF headers/], [24, 80n, /overlaps ELF headers/], [24, 520n, /overlaps ELF headers/],
    [24, 300n, /overlaps ELF headers, executable or loader data/], [24, 384n, /overlaps ELF headers, executable or loader data/],
    [24, 65_632n, /another metadata section/], [24, 65_664n, /another metadata section/],
    [24, 66_042n, /\.digest_md5 is out of bounds/],
  ]) {
    const bytes = runtimeFixture({ digest: true, pie: true });
    bytes.writeBigUInt64LE(value, digestHeader + offset);
    assert.throws(() => appImageRuntimeLayout(bytes), reason);
  }
  const executable = runtimeFixture({ digest: true });
  executable.writeUInt32LE(7, 236); // Mark the digest's containing load segment PF_X.
  assert.throws(() => appImageRuntimeLayout(executable), /overlaps ELF headers, executable or loader data/);
});

const posixTest = process.platform === 'win32' ? it.skip : it;
posixTest('retains the Linux Host and desktop integration when assembling an AppImage from an explicit runtime', () => {
  const root = scratch();
  const { app, resources, runner, stem } = packageLayout('linux', appConfig, root);
  const { id } = appConfig;
  const host = path.join(resources, 'host');
  mkdirSync(host, { recursive: true });
  writeFileSync(path.join(host, 'host'), 'SEA bytes');
  writeFileSync(runner, 'NSH runner');
  const desktop = `[Desktop Entry]\nType=Application\nExec=${stem}\nIcon=${id}\n`;
  writeFileSync(path.join(app, `${id}.desktop`), desktop);
  writeFileSync(path.join(app, `${id}.metainfo.xml`), '<component/>');
  const png = Buffer.alloc(33);
  png.write('89504e470d0a1a0a0000000d494844520000010000000100', 'hex');
  writeFileSync(path.join(app, `${id}.png`), png);
  const stage = path.join(root, 'deb-root');
  const appDir = path.join(root, 'BYOK.AppDir');
  const output = path.join(root, 'BYOK.AppImage');
  const runtime = path.join(root, 'provided-runtime');
  const runtimeNotice = fileURLToPath(appImageRuntimeNotice);
  const stagedRuntime = path.join(root, 'appimage-runtime', 'runtime-x86_64');
  const runtimeBytes = runtimeFixture();
  writeFileSync(runtime, runtimeBytes);
  const systemLibraries = [{ name: 'libgtk-4-1 (>= 4.14)' }];
  const run = (tool, args) => {
    if (tool === 'desktop-file-validate') return;
    if (tool === 'readelf') {
      assert.deepEqual(args, ['--wide', '--dynamic', stagedRuntime]);
      writeFileSync(runtime, 'runtime replaced at the input pathname');
      return 'There is no dynamic section in this file.';
    }
    assert.deepEqual([tool, ...args], ['appimagetool', '--no-appstream', '--runtime-file', stagedRuntime, appDir, output]);
    assert.deepEqual(readFileSync(stagedRuntime), runtimeBytes);
    writeFileSync(output, Buffer.concat([readFileSync(stagedRuntime), Buffer.from('SquashFS fixture payload')]));
    assert.equal(readFileSync(path.join(appDir, 'usr', 'lib', id, 'resources', 'host', 'host'), 'utf8'), 'SEA bytes');
    assert.equal(readFileSync(path.join(appDir, `${id}.desktop`), 'utf8'), desktop);
    assert.deepEqual(readFileSync(path.join(appDir, `${id}.png`)), png);
    assert.equal(readlinkSync(path.join(appDir, '.DirIcon')), `${id}.png`);
    const requirements = readFileSync(path.join(appDir, 'SYSTEM-REQUIREMENTS.txt'), 'utf8');
    assert.match(requirements, /libgtk-4-1 \(>= 4\.14\)/);
    assert.match(requirements, /The static Type 2 runtime bundles libfuse3, Squashfuse, zstd and zlib/);
  };
  stageLinuxInstall({ app, stage, id, executable: stem, run });
  const inventory = buildAppImage({ stage, appDir, output, runtime, runtimeNotice, app: appConfig, executable: stem, systemLibraries, run });
  assert.equal(inventory.sha256, createHash('sha256').update(runtimeBytes).digest('hex'));
  assert.deepEqual(inventory.libraries, []);
  assert.equal(readFileSync(path.join(appDir, inventory.notice), 'utf8'),
    `AppImage runtime SHA-256: ${inventory.sha256}\n\n${readFileSync(appImageRuntimeNotice, 'utf8')}`);
});

function thinMacho64Fixture({ cpuType = 0x0100000c, cpuSubtype = 0, uuid = Buffer.alloc(16, 0xaa), includeUuid = true } = {}) {
  const dummyCmdSize = 16;
  const uuidCmdSize = includeUuid ? 24 : 0;
  const sizeofcmds = dummyCmdSize + uuidCmdSize;
  const ncmds = includeUuid ? 2 : 1;
  const payload = Buffer.from('macho-payload-bytes');
  const buf = Buffer.alloc(32 + sizeofcmds + payload.length);
  buf.writeUInt32LE(0xfeedfacf, 0); // MH_MAGIC_64
  buf.writeInt32LE(cpuType, 4);
  buf.writeInt32LE(cpuSubtype, 8);
  buf.writeUInt32LE(2, 12); // MH_EXECUTE
  buf.writeUInt32LE(ncmds, 16);
  buf.writeUInt32LE(sizeofcmds, 20);
  // First load command: benign LC_SEGMENT_64-like filler before LC_UUID so parser must walk ncmds.
  buf.writeUInt32LE(0x19, 32);
  buf.writeUInt32LE(dummyCmdSize, 36);
  if (includeUuid) {
    buf.writeUInt32LE(0x1b, 32 + dummyCmdSize); // LC_UUID
    buf.writeUInt32LE(24, 32 + dummyCmdSize + 4);
    uuid.copy(buf, 32 + dummyCmdSize + 8);
  }
  payload.copy(buf, 32 + sizeofcmds);
  return buf;
}

function fatMachoFixture(slices) {
  const headerSize = 8 + slices.length * 20;
  let offset = headerSize;
  const parts = [Buffer.alloc(headerSize)];
  parts[0].writeUInt32BE(0xcafebabe, 0); // FAT_MAGIC
  parts[0].writeUInt32BE(slices.length, 4);
  for (let i = 0; i < slices.length; i++) {
    const slice = slices[i];
    const entry = 8 + i * 20;
    parts[0].writeInt32BE(slice.readInt32LE(4), entry);
    parts[0].writeInt32BE(slice.readInt32LE(8), entry + 4);
    parts[0].writeUInt32BE(offset, entry + 8);
    parts[0].writeUInt32BE(slice.length, entry + 12);
    parts[0].writeUInt32BE(14, entry + 16);
    parts.push(slice);
    offset += slice.length;
  }
  return Buffer.concat(parts);
}

it('rewrites thin 64-bit and universal fat Mach-O LC_UUID deterministically and preserves other bytes', () => {
  const arm64A = thinMacho64Fixture({ cpuType: 0x0100000c, cpuSubtype: 0, uuid: Buffer.alloc(16, 0x11) });
  const arm64B = thinMacho64Fixture({ cpuType: 0x0100000c, cpuSubtype: 0, uuid: Buffer.alloc(16, 0x22) });
  const x64 = thinMacho64Fixture({ cpuType: 0x01000007, cpuSubtype: 3, uuid: Buffer.alloc(16, 0x33) });

  const id = { bundleId: appConfig.id, executableName: 'host' };
  const rewrittenA = rewriteMachoLcUuid(arm64A, id);
  const rewrittenB = rewriteMachoLcUuid(arm64B, id);
  assert.deepEqual(rewrittenA, rewrittenB);
  assert.equal(readMachoLcUuids(arm64A)[0].uuid, '11111111-1111-1111-1111-111111111111');
  const [thinEntry] = readMachoLcUuids(rewrittenA);
  assert.match(thinEntry.uuid, /^[0-9A-F]{8}-[0-9A-F]{4}-5[0-9A-F]{3}-[89AB][0-9A-F]{3}-[0-9A-F]{12}$/);

  // Distinct across bundleId, executableName, and cpuType changes.
  const otherBundle = readMachoLcUuids(rewriteMachoLcUuid(arm64A, { ...id, bundleId: 'io.example.other' }))[0].uuid;
  const otherExec = readMachoLcUuids(rewriteMachoLcUuid(arm64A, { ...id, executableName: 'BYOKBots' }))[0].uuid;
  const otherCpu = readMachoLcUuids(rewriteMachoLcUuid(x64, id))[0].uuid;
  assert.equal(new Set([thinEntry.uuid, otherBundle, otherExec, otherCpu]).size, 4);

  // Universal fat Mach-O rewrites every slice deterministically regardless of initial random UUIDs.
  const fatA = fatMachoFixture([arm64A, x64]);
  const fatB = fatMachoFixture([arm64B, thinMacho64Fixture({ cpuType: 0x01000007, cpuSubtype: 3, uuid: Buffer.alloc(16, 0x44) })]);
  const rewrittenFatA = rewriteMachoLcUuid(fatA, id);
  const rewrittenFatB = rewriteMachoLcUuid(fatB, id);
  assert.deepEqual(rewrittenFatA, rewrittenFatB);
  const fatUuids = readMachoLcUuids(rewrittenFatA);
  assert.deepEqual(fatUuids, [
    { cpuType: 0x0100000c, cpuSubtype: 0, uuid: thinEntry.uuid },
    { cpuType: 0x01000007, cpuSubtype: 3, uuid: otherCpu },
  ]);
});

it('fails closed when Mach-O LC_UUID inputs are invalid, non-Mach-O, truncated, or missing LC_UUID', () => {
  const valid = thinMacho64Fixture();
  assert.throws(() => deriveDeterministicMachoUuid({ bundleId: '', executableName: 'host', cpuType: 1, cpuSubtype: 0 }), /bundleId/);
  assert.throws(() => deriveDeterministicMachoUuid({ bundleId: appConfig.id, executableName: ' ', cpuType: 1, cpuSubtype: 0 }), /executableName/);
  assert.throws(() => rewriteMachoLcUuid(Buffer.from('not a macho binary'), { bundleId: appConfig.id, executableName: 'host' }), /Unsupported Mach-O magic/);
  assert.throws(() => rewriteMachoLcUuid(valid.subarray(0, 16), { bundleId: appConfig.id, executableName: 'host' }), /Truncated/);
  assert.throws(
    () => rewriteMachoLcUuid(thinMacho64Fixture({ includeUuid: false }), { bundleId: appConfig.id, executableName: 'host' }),
    /missing LC_UUID/,
  );
  assert.throws(
    () => rewriteMachoLcUuid(fatMachoFixture([valid, thinMacho64Fixture({ includeUuid: false })]), { bundleId: appConfig.id, executableName: 'host' }),
    /missing LC_UUID/,
  );
});

it('strips the runner signature and rewrites its LC_UUID before signing the macOS app bundle', async () => {
  const root = scratch();
  const { app, resources, runner } = packageLayout('darwin', appConfig, root);
  const host = path.join(resources, 'host');
  const dmg = path.join(root, 'BYOK Bots.dmg');
  mkdirSync(path.dirname(runner), { recursive: true });
  writeFileSync(runner, thinMacho64Fixture({ uuid: Buffer.alloc(16, 0x99) }));

  const calls = [];
  let uuidAtAppSign;
  const run = (tool, args) => {
    calls.push([tool, ...args]);
    if (tool === 'codesign' && args.at(-1) === app && args.includes('--sign')) {
      uuidAtAppSign = readMachoLcUuids(readFileSync(runner))[0].uuid;
    }
  };
  await finishMac({ app, host, runner, bundleId: appConfig.id, dmg, dmgRoot: path.join(root, 'dmg'), run });

  const removeIdx = calls.findIndex(call => call[0] === 'codesign' && call[1] === '--remove-signature' && call[2] === runner);
  const appSignIdx = calls.findIndex(call => call[0] === 'codesign' && call.includes('--sign') && call.at(-1) === app);
  assert.ok(removeIdx >= 0 && appSignIdx > removeIdx, 'runner signature must be removed before signing app');
  const expected = readMachoLcUuids(rewriteMachoLcUuid(thinMacho64Fixture({ uuid: Buffer.alloc(16, 0x11) }), {
    bundleId: appConfig.id,
    executableName: path.basename(runner),
  }))[0].uuid;
  assert.equal(uuidAtAppSign, expected);

  const file = path.join(root, 'host-bin');
  writeFileSync(file, thinMacho64Fixture({ uuid: Buffer.alloc(16, 0x77) }), { mode: 0o755 });
  const updated = rewriteMachoLcUuidFile(file, { bundleId: appConfig.id, executableName: 'host-bin' });
  assert.equal(readMachoLcUuids(readFileSync(file))[0].uuid, updated[0].uuid);
  if (process.platform !== 'win32') assert.equal(statSync(file).mode & 0o777, 0o755);

  await assert.rejects(() => finishMac({ app, host, runner, dmg, dmgRoot: path.join(root, 'dmg2'), run }), /both runner and bundleId/);
});

it('stages gen-ui-host WASM beside the bundled Host, passes the license gate, and fails closed if missing', { timeout: 60_000 }, async () => {
  const desktopRoot = path.resolve(fileURLToPath(new URL('../..', import.meta.url)));
  const root = scratch();
  const stage = path.join(root, 'host');
  mkdirSync(stage, { recursive: true });
  const wasmFile = copyGenUiHostWasm(stage);
  assert.equal(path.basename(wasmFile), GEN_UI_HOST_WASM);
  assert.deepEqual(readFileSync(wasmFile).subarray(0, 4), Buffer.from([0x00, 0x61, 0x73, 0x6d]));
  assert.throws(() => copyGenUiHostWasm(stage), /EEXIST/);

  const hostCjs = path.join(stage, 'host.cjs');
  const metafile = await buildHostExecutable({
    entry: path.join(desktopRoot, 'src/host/supervise.ts'),
    format: 'cjs',
    executable: hostCjs,
  });

  // License inventory and THIRD_PARTY_NOTICES admit the staged WASM under @aimpact-inc/gen-ui-host (Apache-2.0).
  const seaStage = path.join(root, 'sea-stage');
  mkdirSync(seaStage, { recursive: true });
  writeFileSync(path.join(seaStage, process.platform === 'win32' ? 'host.exe' : 'host'), '');
  copyGenUiHostWasm(seaStage);
  const inventory = hostLicenseInventory({ root: desktopRoot, host: seaStage, metafiles: [metafile] });
  assert.deepEqual(licenseReport(inventory).refused, []);
  const genUiEntry = inventory.packages.find(entry => entry.name === '@aimpact-inc/gen-ui-host');
  assert.equal(genUiEntry?.license, 'Apache-2.0');
  assert.ok(inventory.reviewed.some(entry => entry.file.endsWith(`/${GEN_UI_HOST_WASM}`) && entry.package === `${genUiEntry.name}@${genUiEntry.version}`));
  const nodeLicense = path.join(root, 'NODE-LICENSE');
  writeFileSync(nodeLicense, 'Node.js is licensed for use as follows:\nfixture');
  const notices = noticesText({
    root: desktopRoot,
    packages: inventory.packages,
    node: { version: 'v24.0.0', licenseFile: nodeLicense },
    firstParty: inventory.reviewed.filter(entry => !entry.package).map(entry => path.basename(entry.file)),
    nsh: { crates: [], packages: [], systemLibraries: [], embedded: [...inventory.wasmNotices] },
    localLicenses: new Map([['.', path.resolve(desktopRoot, '../../LICENSE')]]),
  });
  assert.ok(notices.includes(`${genUiEntry.name}@${genUiEntry.version}\nLicense: Apache-2.0`));
  // Published files hold these packages, which are no inputs of the bundle: a source map names those of minimatch, a
  // review the others. The version is there only when a source states it.
  for (const [name, embedder, license, text] of [
    ['balanced-match', 'minimatch', 'MIT', 'Permission is hereby granted, free of charge'],
    ['brace-expansion', 'minimatch', 'MIT', 'Permission is hereby granted, free of charge'],
    ['@isaacs/nonrecursive-glob-match', 'minimatch', 'BlueOak-1.0.0', 'Blue Oak Model License'],
    ['pdfjs-dist@6.4.299', 'unpdf', 'Apache-2.0', 'Copyright 2024 Mozilla Foundation[^]*TERMS AND CONDITIONS FOR USE'],
    ['brotli', 'unpdf', 'MIT', 'by the Brotli Authors'],
    ['@babel/core@7.29.0', 'jiti', 'MIT', 'Copyright \\(c\\) 2014-present Sebastian McKenzie'],
    ['get-tsconfig@4.14.0', 'jiti', 'MIT', 'Copyright \\(c\\) Hiroki Osame'],
    ['llhttp@9.3.1', 'undici', 'MIT', 'Copyright Fedor Indutny, 2018'],
    ['milo@0.9.0', 'undici', 'ISC', 'Copyright \\(c\\) 2023, and above Paolo Insogna'],
    ['highlight.js@11.9.0', '@earendil-works/pi-coding-agent', 'BSD-3-Clause', 'Copyright \\(c\\) 2006, Ivan Sagalaev'],
    ['@juicesharp/rpiv-todo@2.15.0', '@byok-sdk/worker', 'MIT', 'Copyright \\(c\\) 2026 juicesharp'],
    ['@earendil-works/pi-tui@0.85.1', '@byok-sdk/worker', 'MIT', 'Copyright \\(c\\) 2025 Mario Zechner'],
  ]) {
    const [, section] = notices.split(`\n${name} (embedded in ${embedder}@`);
    assert.ok(section?.split(`\n${'='.repeat(80)}\n`, 2).join('\n').match(new RegExp(`License: ${license}\\n[^]*${text}`)), name);
  }

  // Bundled CJS Host loads WASM cleanly and lists all 4 model tools; removing the WASM fails closed.
  const probeInput = [
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'test', version: '1' } } },
    { jsonrpc: '2.0', method: 'notifications/initialized' },
    { jsonrpc: '2.0', id: 2, method: 'tools/list' },
  ].map(msg => `${JSON.stringify(msg)}\n`).join('');
  const okRun = spawnSync(process.execPath, [hostCjs, 'byok-desktop-widgets-mcp', 'http://127.0.0.1:1'], {
    input: probeInput, encoding: 'utf8', timeout: 30_000,
  });
  assert.equal(okRun.status, 0, okRun.stderr);
  const reply = okRun.stdout.trim().split('\n').map(line => JSON.parse(line)).find(msg => msg.id === 2);
  assert.deepEqual(reply?.result?.tools?.map(tool => tool.name), ['render_widget', 'compose_report', 'patch_report', 'read_report']);

  rmSync(wasmFile);
  const missingRun = spawnSync(process.execPath, [hostCjs, 'byok-desktop-widgets-mcp', 'http://127.0.0.1:1'], {
    input: probeInput, encoding: 'utf8', timeout: 30_000,
  });
  assert.notEqual(missingRun.status, 0);
  assert.match(missingRun.stderr, /ENOENT/);
  assert.match(missingRun.stderr, /gen_ui_wasm_bg\.wasm/);
});
