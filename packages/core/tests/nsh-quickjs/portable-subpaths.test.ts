import { describe, expect, test } from 'nsh/test';

// Exercise the same built targets the export maps point to. This isolated
// NSH project has no runtime dependencies on the other SDK packages.
import * as core from '../../dist/index.js';
import * as cryptoEntry from '../../dist/crypto.js';
import * as directChannel from '../../dist/direct-channel/index.js';
import * as provider from '../../dist/provider-model.js';
import * as sealed from '../../dist/sealed-payload/index.js';
import * as routes from '../../../keys/dist/model-route.js';
import * as catalog from '../../../keys/dist/pi-catalog.js';
import * as memory from '../../../protocol/dist/agent-memory.js';
import * as constants from '../../../protocol/dist/constants.js';
import * as extensionPreview from '../../../protocol/dist/extension-preview.js';
import * as pluginManifest from '../../../protocol/dist/plugin-manifest.js';
import * as reports from '../../../protocol/dist/report-layout.js';
import * as watch from '../../../protocol/dist/watch.js';

describe('Portable SDK entries under hardened QuickJS', () => {
  test('runs under Policy::harden', () => {
    expect(typeof (globalThis as { eval?: unknown }).eval).toBe('undefined');
    expect(() => new Function('return 1')).toThrow('the Function constructor is disabled');
    expect(Object.isFrozen(Object.prototype)).toBe(true);
    expect(Object.isFrozen(Array.prototype)).toBe(true);
  });

  test('loads the public runtime exports', () => {
    for (const entry of [core, cryptoEntry, directChannel, provider, sealed, routes, catalog, memory, constants, extensionPreview, pluginManifest, reports, watch]) {
      expect(Object.keys(entry).length > 0).toBe(true);
    }
  });

  test('applies a report patch without mutating the source or the operation value', () => {
    const base = reports.reportLayoutSpec.parse({
      schemaVersion: reports.REPORT_LAYOUT_SCHEMA_VERSION, root: 'report',
      elements: [
        { id: 'report', type: 'report_root', props: { title: 'A', layout: 'report' }, children: ['data'] },
        { id: 'data', type: 'data_block', props: { sourceId: 's_data', emphasis: 'primary' } },
      ],
      sources: [{ sourceId: 's_data', kind: 'table', binding: {} }],
    });
    const props = { title: 'B', layout: 'report' as const };
    const result = reports.applyReportSpecPatch(base, [
      { op: 'update_element', elementId: 'report', props },
      { op: 'update_element', elementId: 'report', props: { title: 'C' } },
    ]);
    expect(result.ok).toBe(true);
    if (result.ok) expect(reports.reportLayoutSpec.parse(result.value).elements[0]!.props).toEqual({ ...props, title: 'C' });
    expect(base.elements[0]!.props).toEqual({ ...props, title: 'A' });
    expect(props.title).toBe('B');
  });

  test('parses a plugin manifest with schema validation and no code generation', () => {
    const manifest = {
      schemaVersion: '1.0', id: 'local.creator.contract-renewals', name: 'Contract renewals', version: '0.1.0',
      engines: { byok: '>=0.57.0 <1.0.0' }, requires: ['mcpHub'],
      toolsets: [{ id: 'renewals', transport: 'http', url: 'http://127.0.0.1:43180/mcp', auth: { kind: 'none' } }],
      operations: [{
        id: 'renewals-due', toolset: 'renewals', tool: 'renewals_due', description: 'List contracts due for renewal.',
        inputSchema: { type: 'object', additionalProperties: false, required: ['days'], properties: { days: { type: 'integer', minimum: 1, maximum: 90 } } },
        effect: 'read',
      }],
    };
    const parsed = pluginManifest.parsePluginManifest(manifest, { trustDomain: 'local-creator' });
    expect(parsed.ok).toBe(true);
    const shared = pluginManifest.parsePluginManifest(manifest, { trustDomain: 'peer-tofu' });
    expect(shared.ok).toBe(false);
    if (!shared.ok) expect(shared.issues.some(issue => issue.code === 'manifest_trust_domain_mismatch')).toBe(true);
  });
});
