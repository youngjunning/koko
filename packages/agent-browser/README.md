# @joyally/agent-browser

Node 主入口用 Mastra 执行模型和工具循环。Chrome MV3 的 AI SDK Agent 由 [`@joyally/agent-browser-extension/agent`](https://github.com/youngjunning/koko/tree/main/packages/agent-browser-extension) 提供，两个包分别维护工具参数、执行方式与默认指令。宿主负责标签绑定、权限、凭据和业务结果核验。

普通浏览器的 CLI 和 Node API 使用同一个 Mastra Agent，通过 [Vercel Labs `agent-browser`](https://github.com/vercel-labs/agent-browser) 或 [Mastra `@mastra/agent-browser`](https://github.com/mastra-ai/mastra/tree/main/browser/agent-browser) 执行观察和动作。Chrome 扩展通过浏览器的 DOM 和消息通道操作任务页。每次执行由一个框架驱动模型和工具。

`/agent-browser` 提供 Vercel Labs CLI 会话适配器。`/mastra-browser` 使用 `@mastra/agent-browser` 的 Playwright CDP 接入，绑定宿主为任务提供的单个 Chromium 标签页。

| 入口 | 用途 |
| --- | --- |
| `@joyally/agent-browser`、`/mastra` | 同一 Mastra Agent 与浏览器语义工具 |
| `/agent-browser` | Vercel Labs `agent-browser` CLI 的直接浏览器宿主适配器 |
| `/mastra-browser` | Mastra AgentBrowser 的浏览器宿主适配器，使用宿主提供的 Chromium CDP endpoint |
| `koko-browser` | 默认使用另装的 `agent-browser` CLI，传 `--cdp-url` 时使用 Mastra AgentBrowser |

## 扩展宿主与普通浏览器

`@joyally/agent-browser-extension` 提供 WebExtension Host Session 和 Chrome MV3 的 AI SDK Agent。它也提供 `/dom`、`/navigation`、页面 IIFE 和 DOM 许可证。Chrome 宿主可使用受权 `debugger` 为已绑定任务标签截图。Firefox 和 Safari 暂不提供截图工具。

上游 Vercel `agent-browser` 的命令与 daemon 是控制能力；小可的 Mastra Agent 负责理解目标、选择工具和判断完成。当前 `/agent-browser` 适配器使用独立会话、JSON 命令、精确来源检查和动作后重新观察；默认子进程清除继承的 `AGENT_BROWSER_*` 连接配置，并指定临时空配置，避免误接入用户现有会话。快照前后及动作派发前都核对页面来源，失败快照会清除旧引用资格；动作取消后标记结果未知，重试前必须重新观察。直连工具契约不会向模型暴露尚未支持的快照分页和按序号选择。CLI 只用 `open`、`snapshot`、`click`、`fill/type`、`select`、`scroll` 与 `screenshot`，不调用上游 `chat`。目录中的替身命令测试没有启动真实浏览器或上游 daemon。`visualSnapshot` 尚未映射，调用时会明确报错。

普通浏览器 CLI 示例（在受控环境另装 Vercel Labs `agent-browser` 后运行）：

```sh
koko-browser run --url https://example.com --task '读取页面标题' --model openai/gpt-4o
```

宿主已经准备好仅包含一个任务标签页的 Chromium 时，可把专用 CDP 地址传给 Mastra AgentBrowser。Node 调用方也可从 `/mastra-browser` 导入 `createMastraBrowserTransport({ cdpUrl, allowedOrigins })`，把它传给 `createBrowserAgent`，并在任务结束后调用 `close()`。

```sh
koko-browser run --url https://example.com --task '读取页面标题' --model openai/gpt-4o \
  --cdp-url http://127.0.0.1:9222
```

CDP 地址由受信宿主配置，端点需提供 Chromium 的 `/json/list` 发现接口。适配器绑定该端点上唯一的现有任务页。页面或子框架超出授权来源、出现额外标签页或原标签页关闭时，适配器拒绝继续读取或操作。页面快照支持视图和深度选项。关闭适配器只断开连接，宿主负责回收浏览器。`@mastra/agent-browser` 随包安装，使用现有的宿主浏览器。

本机 Ollama 可以传 `--model qwen3.8:27b --model-url http://127.0.0.1:11434/v1`。适配器只接受起始 URL 的来源及显式重复传入的 `--allow-origin` 作为导航目标，并在观察和动作后核对当前页面来源；这不是浏览器网络请求的域名防火墙。私密资料和任务完成断言仍由调用方负责。

可选真实 Chrome 集成测试只操作测试进程创建的 loopback 页面；提供上游 CLI 绝对路径后运行，不要求它成为本包依赖：

```sh
KOKO_AGENT_BROWSER_BIN=/absolute/path/to/agent-browser \
  node --test packages/agent-browser/test/agent-browser-live.test.cjs
```

`createBrowserAgent` 允许宿主通过 `taskTools` 注入 Mastra 工具，供 Skill 对应的业务记录、结果报告或获授权的本机动作使用。`browser_snapshot` 等通用浏览器工具名保留给本包，重名会拒绝创建 Agent。工具执行、权限和私密资料仍由宿主负责。

```sh
pnpm --filter @joyally/agent-browser test
pnpm --filter @joyally/agent-browser pack --dry-run
```
