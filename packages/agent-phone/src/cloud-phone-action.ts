import { z } from 'zod';

const point = z.number().min(0).max(1000).describe('当前截图上的归一化数字坐标，范围 0 到 1000；不能传字符串、数组或 coordinate');

const inputAction = z.object({
  action: z.literal('input').describe('输入并替换文本；只能写 input，不能写 type'),
  x: point,
  y: point,
  text: z.string().min(1).max(200).describe('根据当前任务填写的文本，不能编造'),
});
const swipeAction = z.object({
  action: z.literal('swipe').describe('从 x/y 滑动到 endX/endY'),
  x: point,
  y: point,
  endX: point,
  endY: point,
});
const backAction = z.object({ action: z.literal('back').describe('仅在页面需要系统返回时使用') });
const waitAction = z.object({
  action: z.literal('wait').describe('等待页面加载，不点击'),
  ms: z.number().int().min(100).max(3000).describe('等待毫秒数，整数 100 到 3000'),
});

/** Device operation contract shared by independent execution engines. */
export const cloudPhoneActionSchema = z.discriminatedUnion('action', [
  z.object({
    action: z.literal('tap').describe('点击；只能写 tap，不能写 click'),
    x: point,
    y: point,
    isQuery: z.boolean().describe('点击任意查询或搜索提交按钮时为 true，其余点击为 false；必须是布尔值，不能省略'),
  }),
  inputAction, swipeAction, backAction, waitAction,
]);

/** Model-facing operations keep query intent in the action name, not an extra tap flag. */
export const cloudPhoneModelActionSchema = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('tap').describe('普通点击；不能写 click'), x: point, y: point }),
  z.strictObject({ action: z.literal('query').describe('点击查询或搜索提交按钮；服务端计数并等待结果'), x: point, y: point }),
  inputAction, swipeAction, backAction, waitAction,
]);
