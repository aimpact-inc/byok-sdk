// This is an advisory source preflight, not an updater or a source of trust.
// The actual signed package requirements and shipped native/Host artifact identity
// decide compatibility. Do not add this as a blanket CI gate.
// The release owner supplies the published native-shell base SHA and last
// accepted build from the verified signed feed. Run on a clean checkout.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { parseArgs } from "node:util";
import { fileURLToPath } from "node:url";

const APP = "examples/desktop-bot-app/nsh-app/";
const CONFIG = APP + "nsh.json";
const BRIDGE = "examples/desktop-bot-app/src/bridge/bridge-contract.json";
const UI_EXTENSION = /\.(?:ts|tsx|json|css|svg|png|jpe?g|webp|gif|avif|woff2?|ttf|otf)$/i;
const RUNTIME_UI = new Set([
  APP + "src/bridge.ts",
  APP + "src/desktop.ts",
  APP + "src/links.ts",
  APP + "src/store/shell.ts",
]);

function check(condition, message) {
  if (!condition) throw new Error(message);
}
function git(root, ...args) {
  return execFileSync("git", ["-C", root, ...args], {
    encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 32 * 1024 * 1024,
  });
}
function read(root, sha, path) {
  return git(root, "show", `${sha}:${path}`);
}
function versionTuple(version) {
  check(typeof version === "string" && /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(version),
    "OTA requires a stable app version x.y.z");
  const result = version.split(".").map(Number);
  check(result.every(Number.isSafeInteger), "OTA version components are too large");
  return result;
}
function compareVersion(before, after) {
  const a = versionTuple(before), b = versionTuple(after);
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return Math.sign(b[i] - a[i]);
  }
  return 0;
}
function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]));
  }
  return value;
}
function withoutReleaseFields(config) {
  const { version: _version, build: _build, ...rest } = config;
  return JSON.stringify(canonical(rest));
}
function iconPaths(value) {
  if (typeof value === "string") return [APP + value.replace(/^\.\//, "")];
  if (value && typeof value === "object") return Object.values(value).flatMap(iconPaths);
  return [];
}
function uiPath(path, config) {
  if (RUNTIME_UI.has(path) || iconPaths(config.icon).includes(path)) return false;
  if (path === APP + "App.tsx" || path === APP + "brand/ui.ts") return true;
  if (!UI_EXTENSION.test(path)) return false;
  if (["src/", "brand/assets/", "brand/locales/", "locales/"].some(prefix => path.startsWith(APP + prefix))) return true;
  // Files explicitly shipped through nsh.json assets are native shell resources,
  // not necessarily imported bundle assets. Keep those changes on full releases.
  return path.startsWith(APP + "assets/") && config.assets === undefined;
}
// Known non-runtime source is reported, not used as a reason to force a full
// download. Actual bundle/import provenance must still rule out accidental use.
function nonRuntimePath(path) {
  return /(^|\/)(?:README(?:\.[^/]+)?|AGENTS|CLAUDE|FORKING)\.md$/i.test(path)
    || path.startsWith("docs/") && /\.md$/.test(path)
    || /(^|\/)__(?:tests|fixtures)__(?:\/|$)/.test(path)
    || /\.(?:test|spec)\.(?:ts|tsx|js|mjs|rs)$/.test(path);
}
// These roots are real inputs for this example, not every file in the repo.
// An unclassified path needs artifact-closure review, rather than an assumption
// that it either changes the native/Host build or is safe to distribute.
function knownFullAppInput(path, config) {
  return RUNTIME_UI.has(path) || iconPaths(config.icon).includes(path)
    || ["bun.lock", "package.json", "tsconfig.json"].includes(path)
    || path.startsWith("packages/")
    || path.startsWith("examples/desktop-bot-app/src/")
    || path.startsWith("examples/desktop-bot-app/native/")
    || path.startsWith(APP + "ext/")
    || path.startsWith("examples/desktop-bot-app/scripts/package/")
    || path === "examples/desktop-bot-app/scripts/nsh.mjs"
    || path === "examples/desktop-bot-app/scripts/nsh-pin.json"
    || path === "examples/desktop-bot-app/package.json"
    || path === "examples/desktop-bot-app/brand.config.ts"
    || path === APP + "nsh.lock"
    || path === APP + "capabilities.expected.json"
    || path.startsWith(APP + "assets/") && config.assets !== undefined;
}
function changes(root, baseSha, headSha) {
  const raw = git(root, "diff", "--raw", "-z", "--no-renames", "--no-ext-diff",
    baseSha, headSha, "--");
  if (!raw) return [];
  const items = raw.slice(0, -1).split("\0");
  check(items.length % 2 === 0, "Malformed Git path diff");
  const result = [];
  for (let i = 0; i < items.length; i += 2) {
    const match = /^:(\d{6}) (\d{6}) [a-f0-9]+ [a-f0-9]+ ([AMD])$/.exec(items[i]);
    check(match, `Unsupported Git change at ${items[i+1]}`);
    result.push({ oldMode: match[1], newMode: match[2], status: match[3], path: items[i+1] });
  }
  return result;
}

export function verifyOtaEligibility({ root, baseSha, headSha, previousBuild, previousVersion }) {
  for (const [name, sha] of [["base", baseSha], ["head", headSha]]) {
    check(typeof sha === "string" && /^[a-f0-9]{40}$/.test(sha), `${name} must be an exact Git SHA`);
    check(git(root, "rev-parse", "--verify", `${sha}^{commit}`).trim() === sha, `${name} is not a commit`);
  }
  check(baseSha !== headSha, "OTA needs changes after the native-shell base");
  check(git(root, "rev-parse", "HEAD").trim() === headSha, "Build checkout is not the candidate SHA");
  check(git(root, "status", "--porcelain", "--untracked-files=all").length === 0, "Build checkout is dirty");
  try {
    git(root, "merge-base", "--is-ancestor", baseSha, headSha);
  } catch {
    throw new Error("Native-shell base is not an ancestor of the candidate");
  }

  const before = JSON.parse(read(root, baseSha, CONFIG));
  const next = JSON.parse(read(root, headSha, CONFIG));
  check(typeof next.id === "string" && next.id.length > 0, "Missing app id");
  check(withoutReleaseFields(before) === withoutReleaseFields(next),
    "NSH config changed outside version/build: ship a full native app");
  check(Number.isSafeInteger(before.build) && before.build >= 1, "Invalid native-shell build");
  check(Number.isSafeInteger(previousBuild) && previousBuild >= before.build,
    "Last published build must be at least the native-shell build");
  check(Number.isSafeInteger(next.build) && next.build > previousBuild,
    "OTA build must increase past the last published build");
  check(compareVersion(before.version, previousVersion) >= 0,
    "Last published app version must be at least the native-shell version");
  check(compareVersion(previousVersion, next.version) > 0, "OTA app version must increase past the last published version");

  const delta = changes(root, baseSha, headSha);
  let uiChanges = 0;
  const nonRuntimeChanges = [];
  const unclassifiedChanges = [];
  for (const change of delta) {
    if (change.path === CONFIG) continue;
    if (nonRuntimePath(change.path)) {
      nonRuntimeChanges.push(change.path);
      continue;
    }
    if (uiPath(change.path, next)) {
      check([change.oldMode, change.newMode].every(mode => ["000000", "100644"].includes(mode)),
        `Non-regular or executable frontend file changed: ${change.path}; review before publication`);
      uiChanges++;
      continue;
    }
    check(!knownFullAppInput(change.path, next),
      `Changed native/Host build input: ${change.path}; ship a full native app`);
    unclassifiedChanges.push(change.path);
  }
  check(uiChanges > 0, "No frontend changes");
  const bridge = read(root, baseSha, BRIDGE);
  check(bridge === read(root, headSha, BRIDGE), "Bridge contract changed: ship a full native app");
  return {
    appId: next.id, nativeShellBase: baseSha, candidate: headSha,
    bridgeSha256: createHash("sha256").update(bridge).digest("hex"),
    nativeShellBuild: before.build, previousBuild, previousVersion, version: next.version, build: next.build, uiChanges,
    sourceAssessment: unclassifiedChanges.length === 0 ? "ui-only-candidate" : "artifact-review-required",
    nonRuntimeChanges, unclassifiedChanges,
  };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  try {
    const { values } = parseArgs({
      options: { root: { type: "string", default: process.cwd() }, base: { type: "string" },
        head: { type: "string" }, "previous-build": { type: "string" }, "previous-version": { type: "string" } },
      strict: true,
    });
    const previous = values["previous-build"];
    check(typeof previous === "string" && /^[1-9]\d*$/.test(previous), "Provide --previous-build from the signed feed");
    console.log(JSON.stringify(verifyOtaEligibility({
      root: values.root, baseSha: values.base, headSha: values.head, previousBuild: Number(previous),
      previousVersion: values["previous-version"],
    })));
  } catch (error) {
    console.error(`[ota-eligibility] ${error.message}`);
    process.exitCode = 1;
  }
}
