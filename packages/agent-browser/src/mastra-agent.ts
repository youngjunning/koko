import { createTool } from '@mastra/core/tools';
import { Agent, type AgentConfig, type ToolsInput } from '@mastra/core/agent';
import { assertDistinctToolNames, browserInstructions, describeBrowserTools, describeVisualSnapshotTool, type BrowserTransport } from './browser-tools';

export type { BrowserSnapshot, BrowserTransport } from './browser-tools';

export interface BrowserAgentOptions {
  model: AgentConfig['model'];
  transport: BrowserTransport;
  instructions?: string;
  /** Host-owned business tools; browser tool names remain reserved for this package. */
  taskTools?: ToolsInput;
  id?: string;
  name?: string;
  visualGrounding?: boolean;
}

export function createBrowserTools(transport: BrowserTransport, options: { visualGrounding?: boolean } = {}) {
  const tools = describeBrowserTools(transport);
  return {
    browser_snapshot: createTool(tools.browser_snapshot),
    browser_click: createTool(tools.browser_click),
    browser_type: createTool(tools.browser_type),
    browser_select: createTool(tools.browser_select),
    browser_scroll: createTool(tools.browser_scroll),
    browser_goto: createTool(tools.browser_goto),
    ...(tools.browser_screenshot && { browser_screenshot: createTool(tools.browser_screenshot) }),
    ...(options.visualGrounding && { browser_visual_snapshot: createTool(describeVisualSnapshotTool(transport)) }),
  };
}

/** One Mastra Browser Agent; each host owns tab binding and business success rules. */
export function createBrowserAgent(options: BrowserAgentOptions) {
  const browserTools = createBrowserTools(options.transport, { visualGrounding: options.visualGrounding });
  const taskTools = options.taskTools || {};
  assertDistinctToolNames(browserTools, taskTools);
  return new Agent({
    id: options.id || 'koko-agent-browser',
    name: options.name || '小可 Browser Agent',
    model: options.model,
    instructions: browserInstructions(options),
    tools: { ...browserTools, ...taskTools },
  });
}
