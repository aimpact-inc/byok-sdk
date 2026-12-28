import { z } from 'zod';
import { type AgentHomeAccess, AgentMessageServerContextSchema, type SessionSelection } from '@byok-sdk/wire';
import { HostOfferPlainPayloadSchema, HostOfferSealedPayloadSchema } from '@byok-sdk/wire/internal';

const UNPREPARED_EXECUTION = { preparation: z.never().optional() };
const acceptsExecutionSession = (payload: { session: SessionSelection; homeAccess?: AgentHomeAccess }): boolean =>
  payload.session.mode === 'fresh' || payload.homeAccess === 'memory-reader';
const EXECUTION_SESSION_ERROR = { path: ['session'], message: 'Execution resume requires memory-reader home access' };

/**
 * Persist this validated input before dispatch; the Host owns Turn/generation and outbox.
 *
 * `terminalProjection` is always required (#470). The execution target is the
 * offer's required `target`, validated by the protocol schema. Only readers can resume.
 */
export const AgentExecutionInputSchema = z.object({
  taskId: z.string().min(1),
  deviceId: z.string().min(1),
  payload: HostOfferPlainPayloadSchema.required({ terminalProjection: true })
    .safeExtend(UNPREPARED_EXECUTION).refine(acceptsExecutionSession, EXECUTION_SESSION_ERROR),
  agentMessageContext: AgentMessageServerContextSchema.optional(),
}).strict();
export type AgentExecutionInput = z.infer<typeof AgentExecutionInputSchema>;

/**
 * The sealed counterpart (#654): the payload is the sealed branch of a
 * `task.offer` with the same rules. Submit it through `submitSealedAgentExecution`.
 */
export const SealedAgentExecutionInputSchema = z.object({
  taskId: z.string().min(1),
  deviceId: z.string().min(1),
  payload: HostOfferSealedPayloadSchema
    .required({ terminalProjection: true })
    .safeExtend(UNPREPARED_EXECUTION).refine(acceptsExecutionSession, EXECUTION_SESSION_ERROR),
  agentMessageContext: AgentMessageServerContextSchema.optional(),
}).strict();
export type SealedAgentExecutionInput = z.infer<typeof SealedAgentExecutionInputSchema>;
