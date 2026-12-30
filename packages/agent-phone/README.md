# @joyally/agent-phone

小可的 Phone Agent。它直接拥有手机任务循环、工具契约和强类型设备 Provider 边界，通过宿主注入的 Provider 操作本地真机或 `cloud-phone`。

当前包已经具备可运行、可测试的模型—工具循环、`PhoneDeviceLease`、层级式 `PhoneDeviceProvider` 契约，以及面向截图坐标模型的 `createVisualPhoneRuntime`。阿里云无影云手机通过独立包 `@joyally/agent-aliyun-cloud-phone` 接入。账号和业务结果由宿主管理，当前包提供程序 API。

```sh
pnpm --filter @joyally/agent-phone test
pnpm --filter @joyally/agent-phone pack --dry-run
```
