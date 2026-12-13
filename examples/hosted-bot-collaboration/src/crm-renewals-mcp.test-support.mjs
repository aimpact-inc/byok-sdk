import { parseArgs } from 'node:util';
import { McpServerToolError, serveMcpOverStdio } from '@byok-sdk/client/mcp-server';

const { values } = parseArgs({
  args: process.argv.slice(2),
  options: {
    tenant: { type: 'string' },
    account: { type: 'string' },
  },
  strict: true,
});

const tenantLabel = values.tenant ?? 'default';
const accountLabel = values.account ?? 'default-crm';

const CONTRACTS_BY_TENANT = {
  'tenant-a': [
    { contractId: 'ACME-2027-01', customer: 'Acme Logistics', daysLeft: 5, annualSeats: 120 },
    { contractId: 'ACME-2027-02', customer: 'Northstar Freight', daysLeft: 18, annualSeats: 45 },
    { contractId: 'ACME-2027-03', customer: 'Harbor Supply', daysLeft: 45, annualSeats: 80 },
  ],
  'tenant-b': [
    { contractId: 'BETA-2027-01', customer: 'Beta Retail Group', daysLeft: 3, annualSeats: 300 },
    { contractId: 'BETA-2027-02', customer: 'Cedar Clinics', daysLeft: 29, annualSeats: 60 },
  ],
};

const tools = [
  {
    name: 'renewals_due',
    description: 'List CRM customer contracts due for renewal within the next 1 to 90 days (read-only).',
    annotations: { readOnlyHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        days: { type: 'integer', minimum: 1, maximum: 90 },
      },
      required: ['days'],
      additionalProperties: false,
    },
  },
];

serveMcpOverStdio({
  serverInfo: { name: 'crm-renewals', version: '1.0.0' },
  tools,
  async callTool(call) {
    call.signal.throwIfAborted();
    if (call.name !== 'renewals_due') {
      throw new McpServerToolError(-32601, `Unknown CRM tool: ${call.name}`);
    }
    const rawDays = call.arguments?.days;
    if (typeof rawDays !== 'number' || !Number.isInteger(rawDays) || rawDays < 1 || rawDays > 90) {
      throw new McpServerToolError(-32602, 'Expected days to be an integer from 1 to 90.');
    }
    const rows = CONTRACTS_BY_TENANT[tenantLabel] ?? [];
    const payload = {
      tenantLabel,
      accountLabel,
      contracts: rows.filter((row) => row.daysLeft <= rawDays),
    };
    return {
      content: [{ type: 'text', text: JSON.stringify(payload) }],
      structuredContent: payload,
    };
  },
  onClose: ({ kind }) => {
    process.exitCode = kind === 'eof' ? 0 : 1;
  },
});
