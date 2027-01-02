import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { verifyOtaEligibility } from "./ota-eligibility.mjs";

const { test, afterEach } = await (process.env.VITEST ? import("vitest") : import("node:test"));
const roots = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
const posixTest = process.platform === "win32" ? test.skip : test;

const APP = "examples/desktop-bot-app/nsh-app/";
const CONFIG = APP + "nsh.json";
const BRIDGE = "examples/desktop-bot-app/src/bridge/bridge-contract.json";
const UI = APP + "src/features/Home.tsx";
const NATIVE = APP + "ext/byok-nsh-adapter/src/lib.rs";
const HOST = "examples/desktop-bot-app/src/host/supervise.ts";
const ICON = APP + "assets/brand/app-icon.png";

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "byok-ota-eligibility-"));
  roots.push(root);
  const git = (...args) => execFileSync("git", ["-C", root, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  const write = (path, contents) => {
    const file = join(root, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, contents);
  };
  const config = (patch = {}) => write(CONFIG, JSON.stringify({
    id: "io.example.bot", version: "1.2.0", build: 10,
    icon: "assets/brand/app-icon.png",
    capabilities: { application: true },
    dependencies: { "byok-nsh-adapter": { path: "ext/byok-nsh-adapter" } },
    ...patch,
  }));
  const commit = (message) => {
    git("add", "--all");
    git("commit", "-qm", message);
    return git("rev-parse", "HEAD");
  };
  git("init", "-q", "-b", "main");
  git("config", "user.name", "OTA fixture");
  git("config", "user.email", "fixture@example.invalid");
  config();
  write(BRIDGE, '{"bridgeVersion":36,"rendererMethods":["shell.state"]}\n');
  write(UI, "export const headline = 'old';\n");
  write(NATIVE, "// native\n");
  write(HOST, "// host\n");
  write(ICON, "fixture-non-image");
  write("bun.lock", "locked\n");
  const baseSha = commit("base");
  config({ version: "1.2.1", build: 11 });
  write(UI, "export const headline = 'new';\n");
  const verify = (patch = {}) => {
    const headSha = commit("candidate");
    return verifyOtaEligibility({ root, baseSha, headSha, previousBuild: 10, previousVersion: "1.2.0", ...patch });
  };
  return { root, git, write, config, commit, verify, baseSha };
}

test("committed frontend and a newer app build qualify against the exact native base", () => {
  const f = fixture();
  const result = f.verify();
  assert.equal(result.appId, "io.example.bot");
  assert.equal(result.build, 11);
  assert.equal(result.version, "1.2.1");
  assert.equal(result.nativeShellBase, f.baseSha);
  assert.equal(result.uiChanges, 1);
  assert.match(result.bridgeSha256, /^[a-f0-9]{64}$/);
});
for (const path of [NATIVE, HOST, BRIDGE, "bun.lock", APP + "src/bridge.ts",
  APP + "src/store/shell.ts", ICON, APP + "nsh.lock"]) {
  test(`requires a full package for ${path}`, () => {
    const f = fixture();
    f.write(path, "changed");
    assert.throws(() => f.verify(), /Changed native\/Host build input/);
  });
}
test("rejects changed capabilities or app identity", () => {
  const f = fixture();
  f.config({ version: "1.2.1", build: 11, capabilities: { application: true, fs: { read: ["*"] } } });
  assert.throws(() => f.verify(), /NSH config changed outside version\/build/);
});
test("rejects a build already published", () => {
  const f = fixture();
  assert.throws(() => f.verify({ previousBuild: 11, previousVersion: "1.2.1" }), /increase past the last published build/);
});
test("rejects unchanged app version", () => {
  const f = fixture();
  f.config({ version: "1.2.0", build: 11 });
  assert.throws(() => f.verify(), /app version must increase/);
});
test("refuses dirty checkout and symbolic release source paths", () => {
  const f = fixture();
  const headSha = f.commit("candidate");
  f.write(UI, "uncommitted");
  assert.throws(() => verifyOtaEligibility({ root: f.root, baseSha: f.baseSha, headSha, previousBuild: 10, previousVersion: "1.2.0" }), /dirty/);
  assert.throws(() => verifyOtaEligibility({ root: f.root, baseSha: "main", headSha, previousBuild: 10, previousVersion: "1.2.0" }), /exact Git SHA/);
});
posixTest("refuses a symlink masquerading as a TSX asset", () => {
  const f = fixture();
  symlinkSync("Home.tsx", join(f.root, APP, "src", "features", "link.tsx"));
  assert.throws(() => f.verify(), /Unsupported Git change|Non-regular or executable/);
});
test("refuses sibling history and a candidate with no frontend changes", () => {
  const f = fixture();
  f.git("reset", "--hard", f.baseSha);
  f.config({ version: "1.2.1", build: 11 });
  const head = f.commit("metadata only");
  assert.throws(() => verifyOtaEligibility({ root: f.root, baseSha: f.baseSha, headSha: head, previousBuild: 10, previousVersion: "1.2.0" }), /No frontend changes/);
  f.git("checkout", "-q", "--detach", f.baseSha);
  f.write(UI, "sibling frontend");
  const sibling = f.commit("sibling");
  assert.throws(() => verifyOtaEligibility({ root: f.root, baseSha: head, headSha: sibling, previousBuild: 11, previousVersion: "1.2.1" }), /not an ancestor/);
});

test("docs and tests are advised separately, not treated as full-app changes", () => {
  const f = fixture();
  f.write("docs/example.md", "a README change");
  f.write("examples/desktop-bot-app/nsh-app/src/features/Home.test.tsx", "// test");
  f.write("packages/host/README.md", "host documentation");
  const result = f.verify();
  assert.equal(result.sourceAssessment, "ui-only-candidate");
  assert.equal(result.uiChanges, 1);
  assert.equal(result.nonRuntimeChanges.length, 3);
  assert.deepEqual(result.unclassifiedChanges, []);
});
test("unclassified unrelated scripts request artifact review, not a full rebuild", () => {
  const f = fixture();
  f.write("scripts/docs/device-setup.mjs", "// regenerate docs");
  const result = f.verify();
  assert.equal(result.sourceAssessment, "artifact-review-required");
  assert.deepEqual(result.unclassifiedChanges, ["scripts/docs/device-setup.mjs"]);
});
test("an OTA build cannot reuse the version in the signed feed, even with a larger build", () => {
  const f = fixture();
  f.config({ version: "1.2.1", build: 12 });
  assert.throws(() => f.verify({ previousBuild: 11, previousVersion: "1.2.1" }), /increase past the last published version/);
});


posixTest("CLI preflight runs when invoked through a symlink", () => {
  const f = fixture();
  const head = f.commit("candidate");
  const cli = mkdtempSync(join(tmpdir(), "byok-ota-cli-"));
  roots.push(cli);
  const link = join(cli, "ota-eligibility.mjs");
  symlinkSync(fileURLToPath(new URL("./ota-eligibility.mjs", import.meta.url)), link);
  const result = JSON.parse(execFileSync(process.execPath, [
    link, "--root", f.root, "--base", f.baseSha, "--head", head,
    "--previous-build", "10", "--previous-version", "1.2.0",
  ], { encoding: "utf8" }));
  assert.equal(result.candidate, head);
  assert.equal(result.build, 11);
});
