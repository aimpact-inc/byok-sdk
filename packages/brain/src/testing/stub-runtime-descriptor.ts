import type { BrainAdapterDescriptor } from '../types.js';

/** Brain descriptor shared by stub-based Host tests. */
export const stubBrainDescriptor: BrainAdapterDescriptor = {
  id: 'pi', selectionModes: ['device-default'], coordinator: 'prompt-only', readerResourceFolders: true,
  // Linux hosts require the Agent-memory MCP projection for Agent-bound offers.
  requiresMcpToolsetToolObservation: true,
  capabilities: { steer: false, resume: true, mcpToolsets: true, approvalInteractive: false },
};
