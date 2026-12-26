import { describe, expect, test } from 'nsh/test';

// Exercise the same built targets the export maps point to. This isolated
// NSH project has no runtime dependencies on the other SDK packages.
import * as core from '../../dist/index.js';
import * as cryptoEntry from '../../dist/crypto.js';
import * as directChannel from '../../dist/direct-channel/index.js';
import * as provider from '../../dist/provider-model.js';
import * as sealed from '../../dist/sealed-payload/index.js';
import * as kernel from '../../../kernel/dist/index.js';
import * as routes from '../../../keys/dist/model-route.js';
import * as catalog from '../../../keys/dist/pi-catalog.js';
import * as memory from '../../../protocol/dist/agent-memory.js';
import * as constants from '../../../protocol/dist/constants.js';
import * as extensionPreview from '../../../protocol/dist/extension-preview.js';
import * as reports from '../../../protocol/dist/report-layout.js';
import * as watchContract from '../../../watch-worker/dist/contract.js';

describe('Portable SDK entries under hardened QuickJS', () => {
  test('runs under Policy::harden', () => {
    expect(typeof (globalThis as { eval?: unknown }).eval).toBe('undefined');
    expect(() => new Function('return 1')).toThrow('the Function constructor is disabled');
    expect(Object.isFrozen(Object.prototype)).toBe(true);
    expect(Object.isFrozen(Array.prototype)).toBe(true);
  });

  test('loads the public runtime exports', () => {
    for (const entry of [core, cryptoEntry, directChannel, provider, sealed, kernel, routes, catalog, memory, constants, extensionPreview, reports, watchContract]) {
      expect(Object.keys(entry).length > 0).toBe(true);
    }
  });

  test('loads the task state rules without a Node runtime', () => {
    expect(kernel.TASK_TRANSITIONS.Offered).toEqual(['Claimed', 'Cancelled', 'Failed']);
    expect(kernel.TASK_TRANSITIONS.Complete).toEqual([]);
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
});
