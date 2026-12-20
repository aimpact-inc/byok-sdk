// Runtime policy and the standalone qualification scripts need identical ordering
// even when no OAR driver is installed. Build metadata never affects precedence.
const version = /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
const numeric = /^\d+$/;

/** @param {string} text */
function parts(text) {
  const match = version.exec(text.trim());
  if (!match) return null;
  const prerelease = match[4]?.split('.') ?? [];
  if (prerelease.some(id => /^0\d+$/.test(id))) return null;
  return { core: match.slice(1, 4), prerelease };
}

/** @param {string[]} left @param {string[]} right */
function compareParts(left, right) {
  for (const [index, a] of left.entries()) {
    const b = right[index];
    if (b === undefined) return 1;
    if (a === b) continue;
    const na = numeric.test(a);
    if (na !== numeric.test(b)) return na ? -1 : 1;
    // Numeric identifiers can exceed Number.MAX_SAFE_INTEGER.
    if (na && a.length !== b.length) return a.length - b.length;
    return a < b ? -1 : 1;
  }
  return left.length - right.length;
}

/** @param {string} left @param {string} right */
export function compareRuntimeSemver(left, right) {
  const a = parts(left);
  const b = parts(right);
  if (!a || !b) return null;
  const order = compareParts(a.core, b.core);
  if (order) return order;
  const x = a.prerelease, y = b.prerelease;
  if (!x.length || !y.length) return y.length - x.length;
  return compareParts(x, y);
}
