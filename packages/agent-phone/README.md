# @joyally/agent-phone

小可的 Phone Agent。它直接拥有手机任务循环、工具契约和强类型设备 Provider 边界，通过宿主注入的 Provider 操作本地真机或 `cloud-phone`。

本包提供模型—工具循环、`PhoneDeviceLease`、层级式 `PhoneDeviceProvider` 契约，以及面向截图坐标模型的 `createVisualPhoneRuntime`。宿主提供设备、账号和任务结果核验。

```sh
pnpm --filter @joyally/agent-phone test
pnpm --filter @joyally/agent-phone pack --dry-run
```
