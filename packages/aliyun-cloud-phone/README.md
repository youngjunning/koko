# @joyally/aliyun-cloud-phone

阿里云无影云手机 Provider。调用方提供云凭证和允许使用的设备范围。包内负责发现运行中的实例、排队领取、独占租约、自动续租、OpenAPI 会话、释放和故障隔离。

领取实例后，通过 `lease.device` 读取画面或操作设备：

```ts
import { createWyaPhoneProvider } from '@joyally/aliyun-cloud-phone';

const wya = createWyaPhoneProvider({
  credential: {
    accessKeyId: process.env.ALIBABA_CLOUD_ACCESS_KEY_ID!,
    accessKeySecret: process.env.ALIBABA_CLOUD_ACCESS_KEY_SECRET!,
    securityToken: process.env.ALIBABA_CLOUD_SECURITY_TOKEN,
  },
  instanceIds: ['acp-example'],
});

const lease = await wya.acquire({ waitMs: 30_000 });
try {
  const screenshot = await lease.device.screenshot();
  await lease.device.tap({ x: 100, y: 120 });
} finally {
  try {
    await lease.release();
  } finally {
    await wya.close();
  }
}
```

省略 `credential` 时使用阿里云官方默认凭证链，也可传入会自动轮换的 `@alicloud/credentials` `Credential` 对象。无影云手机 OpenAPI 需要可签名的 AccessKey/STS 凭证，普通控制台账号密码或未定义语义的单个 accessToken 不能替代它。

默认必须配置 `instanceIds` 或 `instanceGroupIds`；只有显式设置 `discoverAll: true` 才会扫描账号可见实例。默认租约存储只适用于单进程；多实例部署需传入具备原子 `claim/renew/release` 的共享 `leaseStore`。应用安装、业务登录、任务状态和结果验收仍由调用方负责。

ASCII 文本可直接输入；中文等 Unicode 文本需要设备预装并启用 ADBKeyboard，同时设置 `unicodeInput: true`。Provider 不会静默安装输入法或改变设备系统设置。

已有无影云手机 session 的兼容接入可用 `createWyaDeviceProvider(session)`；`createWyaPhoneProvider(session)` 的 0.1 调用方式仍保留，但已标记为过渡兼容。

已有设备租约的宿主可以使用 `createWyaOpenApiHandle(client, instanceId)`，或向 `EcpCloudPhoneSession` 注入自己的命令和截图传输。后者提供命令执行结果轮询、屏幕尺寸、UI 层级及输入，并支持宿主注入输入法和录屏文件策略。应用继续负责鉴权和设备释放。

Stream 宿主可以调用 `launchWyaStreamBrowser`，传入 Playwright 启动器和可选的浏览器路径。macOS 默认使用已安装的 Chrome。Linux 宿主可以注入启动参数、浏览器制品解包、运行库与字体环境，以及临时目录清理。SDK 用实际启动结果检测兼容性，记录失败阶段和识别出的缺失动态库。启动成功后，调用方负责关闭浏览器和清理返回的临时目录。OpenAPI 入口的依赖无需安装 Chromium。

`@joyally/aliyun-cloud-phone/stream` 提供 `createWyaStreamConnector` 和 `createWyaTransportRouter`。调用方注入 OpenAPI 客户端、业务地域、Playwright 启动器和已获准使用的无影 Web SDK 资源。Connector 管理共享浏览器、每个会话的页面、连接票据、命令和截图。Router 按设备租约使用，在 Stream 建连失败时才回退 OpenAPI，诊断或大输出命令直接走 OpenAPI。发出设备命令后的超时或断线会返回结果未知的错误，便于宿主停止任务或隔离设备。宿主继续提供租约授权、日志脱敏和设备回池策略。
