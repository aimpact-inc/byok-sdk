import { type LogicalModelId, MODEL_PROFILES } from '@byok-sdk/protocol';

export const testModel = (logicalModelId: LogicalModelId) => ({ logicalModelId, modelProfile: MODEL_PROFILES[logicalModelId] });
