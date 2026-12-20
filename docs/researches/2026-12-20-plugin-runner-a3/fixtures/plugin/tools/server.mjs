// A3 fixture plugin script: the equity pilot's compute-dcf operation (PRD §4.1), self-contained ESM that
// uses only ECMAScript and the injected context, so both runner routes execute it unchanged.
// The data source answers in Tushare's shape: { code, msg, data: { fields, items } }.

function projectCashflows(base, growth, years) {
  const flows = [];
  let value = base;
  for (let year = 1; year <= years; year++) {
    value *= 1 + growth;
    flows.push(value);
  }
  return flows;
}

function presentValue(flows, rate, terminalGrowth) {
  let total = 0;
  flows.forEach((flow, index) => {
    total += flow / (1 + rate) ** (index + 1);
  });
  const last = flows[flows.length - 1];
  const terminal = (last * (1 + terminalGrowth)) / (rate - terminalGrowth);
  return total + terminal / (1 + rate) ** flows.length;
}

export function valuation(history, { years, discountRate }) {
  const sorted = [...history].sort((a, b) => a.period.localeCompare(b.period));
  const first = sorted[0].freeCashflow;
  const last = sorted[sorted.length - 1].freeCashflow;
  const growth = Math.min(0.25, Math.max(-0.1, (last / first) ** (1 / (sorted.length - 1)) - 1));
  const flows = projectCashflows(last, growth, years);
  const rates = [-0.02, -0.01, 0, 0.01, 0.02].map(step => Number((discountRate + step).toFixed(4)));
  const terminalGrowths = [0.02, 0.03, 0.04];
  return {
    growth: Number(growth.toFixed(6)),
    enterpriseValue: Math.round(presentValue(flows, discountRate, 0.03)),
    sensitivity: {
      rows: rates,
      columns: terminalGrowths,
      values: rates.map(rate => terminalGrowths.map(terminalGrowth => Math.round(presentValue(flows, rate, terminalGrowth)))),
    },
  };
}

export default function createTools(context) {
  return {
    async compute_dcf_valuation(input) {
      const years = input.years ?? 5;
      const discountRate = input.discountRate ?? 0.09;
      const response = await context.fetch('https://api.tushare.pro/', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ api_name: 'cashflow', params: { ts_code: input.tsCode }, fields: 'end_date,free_cashflow' }),
      });
      if (!response.ok) throw new Error(`the data source answered ${response.status}`);
      const payload = await response.json();
      if (payload.code !== 0) throw new Error(`the data source refused the request: ${payload.msg}`);
      const { fields, items } = payload.data;
      const period = fields.indexOf('end_date');
      const cash = fields.indexOf('free_cashflow');
      const history = items.map(item => ({ period: item[period], freeCashflow: item[cash] }));
      context.log(`read ${history.length} periods`);
      const result = valuation(history, { years, discountRate });
      return { tsCode: input.tsCode, years, discountRate, ...result, widgetSpec: { kind: 'ValuationSensitivity', ...result.sensitivity } };
    },
  };
}
