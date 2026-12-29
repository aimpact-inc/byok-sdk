/** The Worker with the faults of `H_FAULT`, and with an answer that says which instance is there. Only the tests start it. */
import { HostClock as Clock } from './clock';
import type { DurableObjectState, Env } from './env';
import { seamsOf } from './faults.test-support';
import worker from './worker';

interface TestEnv extends Env {
  readonly H_TEST_INSTANCE: string;
  readonly H_FAULT?: string;
}

export class HostClock extends Clock {
  constructor(state: DurableObjectState, env: TestEnv) {
    super(state, env, seamsOf(env.H_FAULT));
  }
}

const entry: typeof worker = {
  ...worker,
  async fetch(request, env, ctx) {
    const { H_TEST_INSTANCE: identity, H_FAULT: faults } = env as TestEnv;
    if (new URL(request.url).pathname === `/__test_ready/${identity}`) return new Response(identity);
    return worker.fetch(request, env, ctx, seamsOf(faults));
  },
};
export default entry;
