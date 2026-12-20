import { describe, expect, it } from 'vitest';
import { satisfiesRange } from '../plugin-profile/semver-range.js';

describe('satisfiesRange (manifest engines)', () => {
  it.each([
    ['0.57.0', '>=0.57.0 <1.0.0', true],
    ['1.0.0', '>=0.57.0 <1.0.0', false],
    ['0.57.3', '^0.57.0', true],
    ['0.58.0', '^0.57.0', false],
    ['1.9.0', '^1.2.3', true],
    ['2.0.0', '^1.2.3', false],
    ['0.0.4', '^0.0.3', false],
    ['1.2.9', '~1.2.3', true],
    ['1.3.0', '~1.2.3', false],
    ['1.4.0', '1.x', true],
    ['2.0.0', '1.x', false],
    ['5.0.0', '*', true],
    ['1.5.0', '1.2.3 - 1.6', true],
    ['1.7.0', '1.2.3 - 1.6', false],
    ['1.0.0', '=1.0.0', true],
    ['1.0.1', '1.0.0', false],
    // A prerelease matches only a comparator on the same version that has a prerelease.
    ['1.0.0-rc.1', '>=1.0.0-beta <2.0.0', true],
    ['1.1.0-rc.1', '>=1.0.0 <2.0.0', false],
  ] as const)('%s in %s is %s', (version, range, expected) => {
    expect(satisfiesRange(version, range)).toBe(expected);
  });

  it('cannot read a range it does not understand', () => {
    expect(satisfiesRange('1.0.0', '>=x.y')).toBeUndefined();
    expect(satisfiesRange('1.0.0', '1.0.0 ||')).toBeUndefined();
    expect(satisfiesRange('not-a-version', '>=1.0.0')).toBeUndefined();
  });
});
