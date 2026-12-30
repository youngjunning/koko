# @joyally/agent-browser-extension

小可 Browser Agent 的 Chrome MV3 包。`/agent` 提供 AI SDK `ToolLoopAgent` 工厂；包主入口提供 WebExtension Host Session，用于绑定标签、传递 DOM 观察与动作、检查文档代次。模型、业务 Skill 和受控页面中继由调用方传入。

浏览器 bundle 随包附带 `dist/THIRD_PARTY_NOTICES.txt`。

## Chrome MV3 扩展内运行

构建时从 `@joyally/agent-browser-extension/agent` 导入 Agent，并把模块打包到扩展目录。后台配置为模块 Service Worker，从扩展包内加载制品。扩展运行在 Chrome 中。

```js
import { createBrowserExtensionAgent } from '@joyally/agent-browser-extension/agent';

const agent = createBrowserExtensionAgent({
  model,
  transport,
  instructions,
  taskTools,
  skills: [{
    name: 'verify-page',
    description: 'Verify a result on the task page.',
    load: ({ signal }) => readBundledVerificationSkill(signal),
  }],
});
const result = await agent.generate({ prompt, abortSignal: controller.signal });
```

`createBrowserAgent` 是同一工厂的兼容入口。新接入使用 `createBrowserExtensionAgent`。

传入可在浏览器运行的 AI SDK 模型实例和绑定任务的 `BrowserTransport`。宿主可把已选中的 `SKILL.md` 放入 `instructions`。对于按需加载，传入 `skills` 后 Agent 会登记名称和简介，并注册 `loadSkill({ name })`。每个条目的 `load` 由宿主实现，用于读取对应的包内文件并返回正文。模型只能选择清单中的精确名称。业务工具通过 `taskTools` 提供。Agent 在已有浏览器命令执行期间拒绝重叠命令。已派发动作在取消后的页面效果需要重新观察。

`/agent` 还导出 `TokenLimiter`。使用兼容 OpenAI 的模型端点时，宿主可在发送前按估算预算压缩较早消息，保留系统指令和完整的工具调用及回执。

## 页内 DOM 与导航

| 入口 | 用途 |
| --- | --- |
| `/dom`、`/navigation` | DOM 观察、动作和同标签导航的模块入口 |
| `/iife/dom.js`、`/iife/navigation.js` | 无模块加载器的浏览器页面脚本；全局名分别为 `KokoBrowserDom`、`KokoSameTabNavigation`，不包含 Agent 决策循环 |

`/dom` 的可操作元素引用在同一脚本生命周期内持续递增；新快照不会把旧 `@e` 号码分给另一个元素。页面动作仍校验快照 token、URL 和元素语义。嵌入方须保持注入 bundle 幂等：不要在同一文档重复初始化 DOM 运行时后继续沿用旧消息监听器。

## WebExtension Host Session

`createWebExtensionHostSession` 接受调用方提供的 WebExtension API、目标标签、允许的 URL 和可选的注入文件。默认绑定主 frame；调用方传入已发现的 `frameId` 时，宿主用 `webNavigation.getFrame` 逐次核对目标 frame 与顶层标签的 URL，并分别复核站点权限，消息和只读补注入都指向该 frame。顶层或目标 frame 的 `onCommitted` 事件会废弃旧引用；子 frame 会话不提供整标签导航或截图。每条页面命令带协议版本 `2` 和独立 `requestId`，页面回执必须原样回显版本与 ID。旧页面脚本的快照无法建立动作资格；版本不匹配时提示重新加载扩展并刷新任务页，以替换同文档驻留的旧监听器。不匹配的快照被丢弃；已派发动作的回执不匹配时，页面效果按未知处理并要求重新观察。`send` 只在只读快照缺少接收端时尝试补注入，补注入前重新绑定标签，注入文件还须在执行入口自行检查 URL，以覆盖导航竞态。`goto` 单独通过 `tabs.update` 导航已绑定标签，先规范化 HTTP(S) 地址，再让调用方核对同一地址；返回值只说明导航已派发。关闭会话后的迟到回执不得报成功，页面效果须重新观察。此后必须取得带页面 URL 和新文档身份的快照，旧文档的迟到快照不能恢复元素引用。动作回执丢失时不会重放动作，并报告结果未知。`capabilities` 区分已确认可用、尚未验证、缺站点权限与不支持的能力；`send` 在派发前复核当前任务站点的持久授权，不要求调用方声明的其他站点也同时获权。目标标签开始重载、关闭或相关站点授权撤销时，旧元素引用失效。`permissionOrigins` 不推断 `activeTab` 临时授权。

本包提供 CommonJS 模块与 `KokoBrowserExtensionHost` IIFE；页面侧另提供 `KokoBrowserMessageJson` IIFE。宿主在绑定标签或派发动作前拒绝 `undefined`、`NaN`、`Map`、`URL`、循环对象等非 JSON 值，页面在执行命令前用同一份校验器检查；协议版本 `2` 还限定 `snapshot/click/type/select/scroll/goto/screenshot` 的字段、取值和动作文档身份，未知字段会在派发前被拒。页面请求与回执各限制为 1 MiB 的 JSON UTF-8 编码字节数，连同转义、字段名和消息外壳计入；超限命令在绑定标签前拒绝，超限快照不能恢复动作资格。回执必须有协议版本、请求 ID、布尔状态及 JSON 结果或错误。超限或非法动作回执按结果未知处理；页面错误文本也收敛为有界回执。扩展 manifest、后台入口和注入文件由使用方提供。包测试使用模拟 API 覆盖显式子 frame 绑定、权限、注入与跨来源检查。双页 `goto`、文档身份与取消已通过模拟宿主回归。

要在 Chrome 使用定点截图，宿主须声明 `debugger` 权限。Host Session 仅在 `browser_screenshot` 被调用时按绑定 `tabId` 附着，使用 `Page.captureScreenshot`，前后核对主 frame 的 URL、ID 与 loader ID，随后断开。取消或 20 秒超时会终止等待并尝试立即断开；迟到的 attach 清理完之前不允许新截图。Chrome 会显示调试警告栏，企业策略也可能拒绝附着。[Chrome debugger 说明](https://developer.chrome.com/docs/extensions/reference/api/debugger)。曾评估 `tabs.captureVisibleTab`，但它绑定窗口活动标签，前后检查无法严格证明捕获期间的像素属于任务标签，因此不作为 Agent 的截图证据。Firefox、macOS Safari 当前没有本包的定点截图驱动，`capabilities()` 返回 `unsupported`。宿主可继续使用 DOM 观察和动作。

跨来源 frame 可用 `isAllowedTopUrl` 单独限制顶层任务标签，再用 `isAllowedUrl` 限制目标 frame；省略前者时沿用后者。Host Session 在派发前分别检查顶层与子 frame 的 URL 和持久授权，避免把一个获准的 iframe 来源误当成可导航的顶层任务页。Firefox 的 host permission 不区分端口，部署扩展时需要检查实际授权结果。
