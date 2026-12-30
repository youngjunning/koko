# @joyally/agent-phone

小可的 Phone Agent。它直接拥有手机任务循环、工具契约和强类型设备 Provider 边界，通过宿主注入的 Provider 操作本地真机或 `cloud-phone`。

本包提供模型—工具循环、`PhoneDeviceLease`、层级式 `PhoneDeviceProvider` 契约，以及面向截图坐标模型的 `createVisualPhoneRuntime`。宿主提供设备、账号和任务结果核验。

接入无影云手机时，`createAliyunCloudPhoneRuntime(session)` 会使用本包依赖的 `@joyally/aliyun-cloud-phone` 将已有会话适配为视觉运行时。会话的领用和释放由宿主负责。本地设备仍可通过 `createVisualPhoneRuntime({ provider })` 接入。

`@joyally/agent-phone/tool-protocol` 提供手机工具 schema、流式设备步骤协议、参数守卫和步骤取消。迁移已有宿主时可通过 `parseArguments` 保留其参数解析行为。工具调用未通过校验时不会下发给设备。

`CloudPhoneNavigationProgress` 复用截图比较结果检测重复导航。宿主提供按指定尺寸解码灰度像素的函数。

```sh
pnpm --filter @joyally/agent-phone test
pnpm --filter @joyally/agent-phone pack --dry-run
```
