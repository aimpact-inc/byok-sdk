import { ResultStubAdapter } from '@byok-sdk/bot-collaboration/testing/host';
import {
  type RuntimeAdapterPrepareInput,
  type RuntimeAdapterPrepareResult,
  freezeRuntimeAdapterDescriptor,
} from '@byok-sdk/runtime';
import { stubRuntimeDescriptor } from '@byok-sdk/runtime/testing';

export const desktopStubDescriptor = freezeRuntimeAdapterDescriptor({
  ...stubRuntimeDescriptor,
  mcpLoopbackGateway: true,
  // These tests supply tool observations themselves or never invoke the placeholder servers.
  requiresMcpToolsetToolObservation: false,
  capabilities: { ...stubRuntimeDescriptor.capabilities, skills: true },
});

export class DesktopResultRuntime extends ResultStubAdapter {
  override readonly descriptor: typeof desktopStubDescriptor;

  constructor(id = desktopStubDescriptor.id, skills = true) {
    super();
    this.descriptor = freezeRuntimeAdapterDescriptor({
      ...desktopStubDescriptor, id, capabilities: { ...desktopStubDescriptor.capabilities, skills },
    });
  }

  override async prepare(input: RuntimeAdapterPrepareInput): Promise<RuntimeAdapterPrepareResult> {
    const prepared = await super.prepare(input);
    if (prepared.kind !== 'prepared') return prepared;
    const { operation } = prepared;
    return { ...prepared, operation: { ...operation, start: async start => {
      const session = await operation.start(start);
      if (start.manifest.sessionRef !== undefined) {
        Object.defineProperty(session, 'sessionRef', { value: start.manifest.sessionRef });
      }
      return session;
    } } };
  }
}
