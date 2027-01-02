import { createPhoneAgentRuntime } from '@joyally/agent-phone';

/** Bind the published lightweight Phone Agent to a Koko Station host provider. */
export function createStationPhoneAgent(options = {}) {
  if (!options.provider || !options.lease || typeof options.instructions !== 'string' || typeof options.complete !== 'function')
    throw new Error('Koko Station Phone Agent requires a provider, lease, instructions and model completion function.');
  return createPhoneAgentRuntime({
    instructions: options.instructions,
    lease: options.lease,
    provider: options.provider,
    complete: options.complete,
    ...(options.maxSteps === undefined ? {} : { maxSteps: options.maxSteps }),
  });
}

