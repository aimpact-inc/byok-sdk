/** What a device answers beside its messages: whether it took a text for an agent, or prepared an input. */
import { type Clock, isCloudError } from '@byok-sdk/store';
import {
  AGENT_HOME_PROJECTION_CAPABILITY,
  AgentHomeProjectionCompletionRequestSchema,
  InputPreparationCompletionRequestSchema,
  InputPreparationStatusQuerySchema,
} from '@byok-sdk/wire/internal';
import type { Context } from 'hono';
import { AGENT_HOME_PROJECTION_COMPLETION_MAX_BODY_BYTES } from '../handlers/agent-home-projections.js';
import { INPUT_PREPARATION_COMPLETION_MAX_BODY_BYTES } from '../handlers/input-preparations.js';
import { readBoundedJsonBody } from '../handlers/shared.js';
import type { ByokCloudObserver } from '../inbound.js';
import type { CloudRouteHandler } from '../router/registry.js';
import type { Runs } from '../runs/runs.js';
import { type AdmissionDeps, type Caller, authenticate, refuseRevoked, spend, unauthorized } from './admission.js';

export interface ControlsDeps extends AdmissionDeps {
  readonly runs: Runs;
  readonly clock: Clock;
  readonly observer?: ByokCloudObserver;
}

function admitted(deps: ControlsDeps, answer: (c: Context, caller: Caller, now: bigint) => Promise<Response>): CloudRouteHandler {
  return async (c) => {
    const caller = await authenticate(c, deps);
    if (caller === undefined) return unauthorized(c);
    const limited = await spend(c, deps, caller, 'request', 1);
    if (limited !== undefined) return limited;
    try {
      return await answer(c, caller, BigInt(deps.clock.now().getTime()));
    } catch (error) {
      const status = isCloudError(error) ? STATUS[error.code] : undefined;
      if (status === undefined) return refuseRevoked(c, deps, error);
      return c.json({ error: (error as { readonly code: string }).code }, status);
    }
  };
}

const STATUS: Readonly<Record<string, 404 | 409 | 422 | undefined>> = {
  agent_capability_missing: 409,
  agent_home_projection_request_not_found: 404,
  agent_home_projection_receipt_mismatch: 422,
  agent_home_projection_completion_conflict: 409,
  input_preparation_request_not_found: 404,
  input_preparation_receipt_mismatch: 422,
  input_preparation_completion_conflict: 409,
};

export function homeCompletionHandler(deps: ControlsDeps): CloudRouteHandler {
  return admitted(deps, async (c, { tenant, installation }, now) => {
    const body = await readBoundedJsonBody(c, AGENT_HOME_PROJECTION_COMPLETION_MAX_BODY_BYTES);
    if (body.tooLarge) return c.json({ error: 'request body too large' }, 413);
    const parsed = AgentHomeProjectionCompletionRequestSchema.safeParse(body.body);
    if (!parsed.success) return c.json({ error: 'invalid Agent-home projection completion' }, 422);
    if (c.req.param('requestId') !== parsed.data.requestId) return c.json({ error: 'agent_home_projection_receipt_mismatch' }, 422);
    await deps.runs.assertCapable(tenant, installation, ['agent-home-contract', AGENT_HOME_PROJECTION_CAPABILITY]);
    const readback = await deps.runs.completeHomeProjection(tenant, installation, parsed.data, now);
    try {
      deps.observer?.onAgentHomeProjectionCompleted?.(readback);
    } catch {
      // The answer is stored. An observer that throws cannot change it.
    }
    return c.json(readback, 200);
  });
}

export function preparationCompletionHandler(deps: ControlsDeps): CloudRouteHandler {
  return admitted(deps, async (c, { tenant, installation }, now) => {
    const body = await readBoundedJsonBody(c, INPUT_PREPARATION_COMPLETION_MAX_BODY_BYTES);
    if (body.tooLarge) return c.json({ error: 'request body too large' }, 413);
    const parsed = InputPreparationCompletionRequestSchema.safeParse(body.body);
    if (!parsed.success) return c.json({ error: 'invalid input preparation completion' }, 422);
    if (c.req.param('requestId') !== parsed.data.requestId) return c.json({ error: 'input_preparation_receipt_mismatch' }, 422);
    return c.json(await deps.runs.completeInputPreparation(tenant, installation, parsed.data, now), 200);
  });
}

export function preparationStatusHandler(deps: ControlsDeps): CloudRouteHandler {
  return admitted(deps, async (c, { tenant, installation }) => {
    const query = InputPreparationStatusQuerySchema.safeParse({
      agentId: c.req.query('agentId'), profileRevision: c.req.query('profileRevision'),
    });
    if (!query.success) return c.json({ error: 'invalid input preparation status query' }, 422);
    const { agentId, profileRevision } = query.data;
    const readback = await deps.runs.inputPreparation(tenant, installation, { agentId, profileRevision }, c.req.param('requestId') ?? '');
    return readback === undefined ? c.json({ error: 'input_preparation_request_not_found' }, 404) : c.json(readback, 200);
  });
}
