import { z } from 'zod';
import { cloudPhoneModelActionSchema } from './cloud-phone-action';

/** Runtime contract registered for phone_action. */
export const cloudPhoneActionInputSchema = (totalSteps = 100) => z.object({
  thought: z.string().min(1).max(160).describe('本次动作的一句简短说明，最多160字；不能省略'),
  step: z.number().int().min(1).max(totalSteps).describe('当前业务计划步骤序号，不是动作累计次数'),
  operation: cloudPhoneModelActionSchema.describe('必填嵌套对象；action 和坐标都放在 operation 内，不能放在顶层'),
}).strict().describe('phone_action 参数：顶层只能按 thought、step、operation 组织；不能把 action 或 coordinate 放在顶层');

export const phoneActionExamples = {
  tap: { thought: '点击目标', step: 1, operation: { action: 'tap', x: 500, y: 330 } },
  query: { thought: '提交查询', step: 1, operation: { action: 'query', x: 500, y: 330 } },
  input: { thought: '输入文本', step: 1, operation: { action: 'input', x: 500, y: 230, text: '<待输入文本>' } },
} as const;

export const cloudPhoneSchemaIssuePaths = new Set([
  'thought', 'step', 'operation', 'operation.action', 'operation.x', 'operation.y',
  'operation.endX', 'operation.endY', 'operation.text', 'operation.ms',
]);

/** Shared format guidance for the initial instruction and invalid-call recovery. */
export const phoneActionFormatInstruction = `phone_action 参数必须是合法 JSON 对象：顶层包含 thought、step、operation，不能把 action、coordinate 放在顶层。operation.action 只能是 tap、query、input、swipe、back、wait；click 和 type 不是合法动作。普通点击用 tap，点击任意查询或搜索提交按钮用 query，两者只传当前截图对应的 x、y 数字坐标（不能用字符串、数组或 coordinate），不要传 isQuery；input 必须传 x、y 数字坐标和 text。坐标范围是 0 到 1000。键名和字符串值必须使用双引号，不能写未加引号的动作名。普通点击示例 ${JSON.stringify(phoneActionExamples.tap)}；提交查询示例 ${JSON.stringify(phoneActionExamples.query)}；输入示例 ${JSON.stringify(phoneActionExamples.input)}。示例只说明结构，step 填当前业务计划步骤，坐标和文本必须来自当前任务与截图；目标不确定时用 phone_observe 重新观察。`;
