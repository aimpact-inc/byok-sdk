import { describe, expect, test } from 'nsh/test';
import createTools from './server.mjs';

const payload = { code: 0, msg: '', data: { fields: ['end_date', 'free_cashflow'], items: [['20211231', 52000000000], ['20221231', 58000000000], ['20231231', 64000000000], ['20241231', 69000000000]] } };

describe('A3 fixture plugin under NSH Policy::harden', () => {
  test('runs createTools(context) with an injected context', async () => {
    expect(typeof (globalThis as { eval?: unknown }).eval).toBe('undefined');
    const context = {
      fetch: async () => ({ ok: true, status: 200, json: async () => payload }),
      log: () => {},
    };
    const tools = createTools(context as never);
    const result = await tools.compute_dcf_valuation({ tsCode: '600519.SH' });
    expect(result.enterpriseValue).toBe(1587037925843);
  });
});
