import { expect, it } from 'vitest';
import { validateRuntimeDetectResult } from '../runtime-detection';
it('preserves typed Codex refusal app_server_unavailable', () => {
  expect(validateRuntimeDetectResult({ kind: 'refused', reason: 'app_server_unavailable' })).toEqual({
    kind: 'refused',
    reason: 'app_server_unavailable',
  });
});
it('preserves typed version_unsupported refusal with unsupportedVersion and rejects unknown reasons', () => {
  expect(validateRuntimeDetectResult({
    kind: 'refused',
    reason: 'version_unsupported',
    unsupportedVersion: { installedVersion: '0.161.0', requiredVersion: '0.175.0' },
  })).toEqual({
    kind: 'refused',
    reason: 'version_unsupported',
    unsupportedVersion: { installedVersion: '0.161.0', requiredVersion: '0.175.0' },
  });
  expect(() => validateRuntimeDetectResult({ kind: 'refused', reason: 'runtime_version_unsupported' })).toThrow();
});
it('preserves an allow or block version verdict on an available result and rejects removed warn', () => {
  const available = { kind: 'available', version: 'codex-cli 0.175.0', versionVerdict: { state: 'allow', minimumVersion: '0.175.0' } };
  expect(validateRuntimeDetectResult(available)).toEqual(available);
  expect(() => validateRuntimeDetectResult({ ...available, versionVerdict: { ...available.versionVerdict, note: 'x' } })).toThrow();
  expect(() => validateRuntimeDetectResult({ kind: 'available', versionVerdict: { state: 'warn', minimumVersion: '0.175.0' } })).toThrow();
});
it('does not accept free-form unsupported vocabulary', () => {
  expect(() => validateRuntimeDetectResult({ kind: 'unsupported' })).toThrow();
  expect(() =>
    validateRuntimeDetectResult({ kind: 'refused', reason: 'anything' }),
  ).toThrow();
});
