# @joyally/agent-aliyun-cloud-phone

阿里云无影云手机 Provider。调用方提供云凭证和允许使用的设备范围。包内负责发现运行中的实例、排队领取、独占租约、自动续租、OpenAPI 会话、释放和故障隔离。

可以独立安装本包，领取实例后直接使用 `lease.device` 的截图、点击和输入方法。应用也可以同时安装 `@joyally/agent-phone`，把领取到的设备对象交给它执行手机任务：

```ts
import { createVisualPhoneRuntime } from '@joyally/agent-phone';
import { createWyaPhoneProvider } from '@joyally/agent-aliyun-cloud-phone';

const wya = createWyaPhoneProvider({
  credential: {
    accessKeyId: process.env.ALIBABA_CLOUD_ACCESS_KEY_ID!,
    accessKeySecret: process.env.ALIBABA_CLOUD_ACCESS_KEY_SECRET!,
    securityToken: process.env.ALIBABA_CLOUD_SECURITY_TOKEN,
  },
  instanceIds: ['acp-allowed1', 'acp-allowed2'],
});

const lease = await wya.acquire({ waitMs: 30_000 });
try {
  const phone = createVisualPhoneRuntime({ provider: lease.device });
  await phone.observe();
  await phone.execute({ action: 'tap', x: 500, y: 500 });
} finally {
  await lease.release();
}
```

省略 `credential` 时使用阿里云官方默认凭证链，也可传入会自动轮换的 `@alicloud/credentials` `Credential` 对象。无影云手机 OpenAPI 需要可签名的 AccessKey/STS 凭证，普通控制台账号密码或未定义语义的单个 accessToken 不能替代它。

默认必须配置 `instanceIds` 或 `instanceGroupIds`；只有显式设置 `discoverAll: true` 才会扫描账号可见实例。默认租约存储只适用于单进程；多实例部署需传入具备原子 `claim/renew/release` 的共享 `leaseStore`。应用安装、业务登录、任务状态和结果验收仍由调用方负责。

ASCII 文本可直接输入；中文等 Unicode 文本需要设备预装并启用 ADBKeyboard，同时设置 `unicodeInput: true`。Provider 不会静默安装输入法或改变设备系统设置。

已有无影云手机 session 的兼容接入可用 `createWyaDeviceProvider(session)`；`createWyaPhoneProvider(session)` 的 0.1 调用方式仍保留，但已标记为过渡兼容。
