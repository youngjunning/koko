import { stepCountIs, tool, ToolLoopAgent, type ToolLoopAgentSettings, type ToolSet } from 'ai';
import { z } from 'zod';
import { assertDistinctToolNames, browserInstructions, describeBrowserTools, type BrowserTransport } from './browser-tools';

export { TokenLimiter, estimateBrowserAgentTokens } from './context-budget';
export type { BrowserSnapshot, BrowserTransport } from './browser-tools';

// MV3 forbids dynamic code generation, including Zod's feature-detection probe.
z.config({ jitless: true });

export interface WebExtensionSkill {
  name: string;
  description: string;
  load: (context: { signal?: AbortSignal }) => Promise<string>;
}

export interface WebExtensionAgentOptions extends
  Omit<ToolLoopAgentSettings, 'model' | 'instructions' | 'tools' | 'stopWhen'> {
  model: Exclude<ToolLoopAgentSettings['model'], string>;
  transport: BrowserTransport;
  instructions?: string;
  skills?: readonly WebExtensionSkill[];
  taskTools?: ToolSet;
  maxSteps?: number;
}

export function createBrowserExtensionAgent({
  transport, instructions, skills = [], taskTools = {}, maxSteps = 60, ...settings
}: WebExtensionAgentOptions) {
  if (!Number.isSafeInteger(maxSteps) || maxSteps < 1) {
    throw new RangeError('maxSteps must be a positive safe integer.');
  }
  if (!settings.model || typeof settings.model !== 'object') {
    throw new TypeError('A browser-compatible model instance is required.');
  }

  // A concurrent observation could invalidate refs during a page action.
  let pending = false;
  async function runBrowserCommand<T>(command: () => Promise<T>): Promise<T> {
    if (pending) throw new Error('A browser command is already in progress. Observe the page again before acting.');
    pending = true;
    try {
      return await command();
    } finally {
      pending = false;
    }
  }

  const browserTools = describeBrowserTools({
    capabilities: transport.capabilities,
    snapshot: (input, context) => runBrowserCommand(() => transport.snapshot(input, context)),
    execute: (action, input, context) => runBrowserCommand(() => transport.execute(action, input, context)),
  });
  const skillsByName = new Map(skills.map(skill => [skill.name, skill]));
  if (skillsByName.size !== skills.length) {
    throw new Error('Skill names must be unique.');
  }
  const skillTools = skills.length ? {
    loadSkill: tool({
      description: 'Load the instructions for an available Skill by its exact name.',
      inputSchema: z.object({ name: z.enum([...skillsByName.keys()]) }).strict(),
      execute: async ({ name }, { abortSignal }) => {
        abortSignal?.throwIfAborted();
        const skill = skillsByName.get(name);
        if (!skill) throw new Error('Unknown Skill.');
        try {
          const content = await skill.load({ signal: abortSignal });
          abortSignal?.throwIfAborted();
          if (content.trim()) return { name, instructions: content };
        } catch {
          abortSignal?.throwIfAborted();
        }
        throw new Error('The host could not load the Skill.');
      },
    }),
  } : {};
  const tools = { ...browserTools, ...skillTools };
  assertDistinctToolNames(tools, taskTools);
  const skillCatalog = skills.length
    ? '按任务选择可用 Skill，通过 loadSkill 读取正文后再执行该 Skill 的操作。可用 Skill：' +
      JSON.stringify(skills.map(({ name, description }) => ({ name, description })))
    : '';
  return new ToolLoopAgent({
    ...settings,
    id: settings.id ?? 'koko-agent-browser',
    instructions: [browserInstructions({ transport, instructions }), skillCatalog].filter(Boolean).join('\n\n'),
    stopWhen: stepCountIs(maxSteps),
    tools: { ...tools, ...taskTools },
  });
}

/** @deprecated Use createBrowserExtensionAgent. */
export const createBrowserAgent = createBrowserExtensionAgent;
