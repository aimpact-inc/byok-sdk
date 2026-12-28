import type { RuntimeAdapterDescriptor } from '../types.js';

/** Runtime descriptor shared by stub-based Host tests. */
export const stubRuntimeDescriptor: RuntimeAdapterDescriptor = {
  id: 'pi', selectionModes: ['device-default'], coordinator: 'prompt-only', readerResourceFolders: true,
  // Linux hosts require the Agent-memory MCP projection for Agent-bound offers.
  requiresMcpToolsetToolObservation: true,
  capabilities: { steer: false, resume: true, mcpToolsets: true, approvalInteractive: false },
};
