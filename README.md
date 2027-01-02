# Koko Station（小可工位）

用自己的电脑和手机搭建一套工位，供团队做体验走查和真机测试。工位上的 Worker 主动连接你部署的服务，浏览器打开状态页就能看到哪些工位在线、各自连接了多少台 Android 设备。

## 先在本机跑起来

需要 Node.js 22.13 或更新版本、pnpm 10.34.4 和支持 `req -addext` 的 OpenSSL。首次体验无需手机、账号或已有服务。

```sh
git clone https://github.com/youngjunning/koko-station.git
cd koko-station
pnpm install --frozen-lockfile
pnpm start
```

此命令先构建 Next.js 应用。等终端显示「本机工位已上线」，打开它给出的本机 `/stations` 地址。列表里应有一条在线的 `local` 工位，最近心跳每 15 秒更新。按 Ctrl+C 退出。

这会启动 Server 和 Worker，使用临时证书和凭证通过 WSS 通信。演示只监听 127.0.0.1，另开一个仅本机可见的免登录 Next.js 预览。本机其他用户也可能看到这台电脑的 CPU 和内存使用率。演示不读取部署配置，也不探测设备，连接数为 0。正常退出时清理临时文件。

## 两台工位复核同一项任务

同一个页面，画面显示和界面树报告的内容可能不同。用本机的两台临时 Worker 各查一份读数，看看哪里需要人工复核。无需启动控制台或接入手机。

```sh
node bin/koko.mjs compare
```

内置示例中，筛选条件和第一条房价都正常。第二条房价的画面不含早餐，界面树却说含早餐。两路单独判断分别是 `fail` 和 `pass`，合并结果为 `review`，命令按约定返回 2。

也可以把自己的检查点保存为 `checks.json`。每个检查点的名称唯一，`expected` 是预期布尔值。把截图与界面树中同一对象、同一时刻的实际观察分别填到 `screen` 和 `tree`。未读到或无法对齐时填 `null`。名称和读数会出现在输出中，请只使用脱敏信息。

```json
[
  {"check":"早餐筛选已选中","expected":true,"screen":true,"tree":true},
  {"check":"第二条房价含早餐","expected":true,"screen":false,"tree":null}
]
```

```sh
node bin/koko.mjs compare --review checks.json
```

1. 两台 Worker 分别通过 WSS 注册、上报心跳，再并行接收各自的预期与读数。控制端核对回执后逐项合并。两路都符合才通过，都不符合判异常，缺失或冲突交人工复核。
2. 进入复核后，临时进程和连接已释放。确认原始证据后，在另一窗口编辑同一文件，只改待复核项的读数。例如确认第二条确实不含早餐，将其 `tree` 改成 `false`，保存后在终端输入 `run`。两台新 Worker 会复测全部检查点，第二次结果应为 `fail`。输入其他内容或结束输入保留待复核。
3. 标准输出每次一行 JSON。同一任务的两次结果共享 `task`，通过 `attempt` 区分。复核不能修改预期、检查点顺序或已确定的读数。需要留存时可将标准输出重定向到本机私有文件。未加 `--review` 时只跑一次。

| 退出码 | 含义 |
| --- | --- |
| 0 | 所有检查通过 |
| 1 | 存在已确认的异常且没有待复核项 |
| 2 | 仍有待复核项。已确认的异常保留在 `checks` 中 |
| 78 | 输入或运行错误，不能作为验收结果 |

`compare` 只核对已提取的布尔读数，不负责 OCR、模型推理或设备操作。临时服务仅监听 127.0.0.1，使用独立凭证和证书。单路请求不含检查点名称，序列化后须适配 4096 字节的 WSS 消息上限。任一路掉线、回执错配或超时，当前轮次不出结论。常规 `server`、`worker` 和 `demo` 的只读协议不接受核验任务。

## 系统关系

```mermaid
flowchart TB
  subgraph current[已实现 · 自托管状态链路]
    direction LR
    console["/stations 控制台"] -->|GET /api/stations| server["自托管 Koko Station Server"]
    worker["Ubuntu Worker"] -->|主动连接 WSS /worker<br/>注册与心跳| server
    worker -->|ADB 读取连接数| android["本机 Android 设备"]
  end

  subgraph compare[已实现 · 本机结构化读数复核]
    cli["koko compare"] -->|画面读数| screen["画面 Worker"]
    cli -->|界面树读数| tree["界面树 Worker"]
    screen -->|回执| result["逐项核对"]
    tree -->|回执| result
    result -->|冲突或缺失| review["人工核对证据"]
    review -->|补充读数后重测| cli
  end

  subgraph planned[规划 · 真机任务闭环]
    direction LR
    caller["人或业务 Agent"] -.->|提交任务| session["任务接口与工位租约"]
    session -.->|在授予的会话内运行| phone["Phone Agent + Worker"]
    phone -.->|动作记录与截图| outcome["任务结果核验与归还"]
  end

  current ~~~ planned
```

`pnpm start` 在本机启动 Server 和 Worker，生产模式由同一个 HTTPS 应用提供控制台、状态 API 和 WSS 入口。Worker 上报的 Android 连接数仅供观察，可调度容量当前为 0。

目标任务先从 Android 真机跑通领用、操作、独立核验和归还。Koko Station 现在提供 `createAdbPhoneProvider` 和 `createStationPhoneAgent`，把 ADB 设备接入已发布的 `@joyally/agent-phone` 任务循环。宿主必须显式提供匹配设备的租约和模型 `complete` 回调，Worker 不会自行启动模型或把设备状态冒充业务完成。Browser Agent 可经 `agent-browser` 操作自己的浏览器宿主。Desktop 执行仍在规划，候选驱动为 [`agent-desktop`](https://github.com/vercel-labs/agent-desktop) 和 [Cua Driver](https://github.com/trycua/cua)。

### Phone Agent 宿主接入

`src/phone/adb-phone-provider.mjs` 是轻量 ADB 适配器。它负责打开 App、读取带 `@e1` 引用的 UI 层级、点击、普通文本输入、滑动、系统返回和 PNG 截图。直接截图流被截断时，它会有界地改用设备端 PNG 文件回读，并在两条路径上都拒绝不完整画面。对于已知 USB 截图传输不稳定的设备，可以显式设置 `KOKO_PHONE_SCREENRECORD=1`，在前两条路径失败且设备仍在线时用 1 秒 `screenrecord` 取 H.264 首帧，再由 `ffmpeg` 解码为 PNG。该回退默认关闭，避免把额外的宿主依赖隐藏在普通路径里。`src/phone/adb-visual-phone-provider.mjs` 复用同一租约接入 Phone Agent 的视觉运行时，为 Flutter 等自绘界面提供坐标点击、输入、滑动和截图。每个动作都核对 `PhoneDeviceLease.deviceId`，层级动作只接受最近一次快照的引用，动作后会使旧引用失效。它不会解析酒店业务、推断价格或绕过系统权限。

`src/phone/adb-device-readiness.mjs` 在 smoke 开始前只读回 `adb devices -l`，并在 macOS 上通过 `src/phone/usb-hardware-probe.mjs` 分开记录 USB 硬件是否被宿主发现。请求的序列号缺失时返回稳定的 `device-unavailable`，设备处于 `unauthorized` 或其他非 `device` 状态时返回 `device-not-ready`。USB 硬件已发现不等于 ADB 已列出或已授权，Harness 会保留 `hardwareDetected` 与 ADB 状态，不会静默改用另一台设备、模拟器或夹具。

部分 App 冷启动或页面切换时，Android `uiautomator dump` 可能瞬时终止。PhoneHarness 对这一次设备读屏失败做一次 200ms 有界重试，第二次仍失败就把原错误交给上层，不把旧层级或夹具结果伪装成新观察。

`src/phone-agent.mjs` 只把租约、Provider 和模型回调交给 `@joyally/agent-phone`。这样 Koko Station 保留设备执行边界，Phone Agent 保留模型工具循环和证据约束。当前 Worker 心跳仍是观察入口，真实任务会话需要由上层工位服务显式创建。

Worker 可通过 `KOKO_PHONE_PROVIDER=adb` 显式声明 `phone-host.adb.v1` 能力。工位 API 和控制台只显示这个只读能力声明，不把它解释成已连接设备、已取得租约或已完成业务任务。

可以用 `KOKO_PHONE_DEVICE=emulator-5554 KOKO_PHONE_DEVICE_KIND=emulator KOKO_ADB_PATH=/path/to/adb pnpm test:phone-live` 做一次真实只读 smoke。设置可选的 `KOKO_PHONE_APP=com.taobao.trip` 会先打开已安装 App。命令只读取 UI 层级和完整截图，不点击、不输入，也不会替代租约或业务验收。`KOKO_PHONE_DEVICE_KIND` 可填 `real-device`、`emulator`、`cloud-phone` 或 `fixture`，省略时回执标为 `unknown`，不会被当作业务证据。

需要把定位权限和同一份 live 回执关联时，给命令增加 `KOKO_PHONE_CHECK_LOCATION=true`。要在启动 App 前授予权限，再显式增加 `KOKO_PHONE_GRANT_LOCATION=true`。两项开关默认关闭，权限回执仍只表示系统状态，不表示 App 页面已通过。

定位权限准备是宿主环境步骤，不进入 Phone Agent 模型循环。先只读回读三个 App 的系统权限和 AppOps：`KOKO_PHONE_DEVICE=emulator-5554 KOKO_PHONE_DEVICE_KIND=emulator KOKO_PHONE_APPS=ctrip.android.view,com.Qunar,com.taobao.trip pnpm test:phone-location-permission`。明确要授予时再加 `KOKO_PHONE_GRANT=true`。回执会标明设备来源、系统 `granted`、AppOps 状态和 `businessAssertion: host-required`，不会把定位授权推断为 App 页面已通过。

自绘界面可以用 `KOKO_PHONE_DEVICE=emulator-5554 KOKO_PHONE_DEVICE_KIND=emulator KOKO_PHONE_APP=com.taobao.trip KOKO_PHONE_VISUAL_OPS='[{"action":"tap","x":500,"y":529},{"action":"input","x":463,"y":250,"text":"Hangzhou hotel"}]' KOKO_PHONE_OUTPUT_DIR=/tmp/koko-visual pnpm test:phone-visual-live` 复现。脚本默认在打开 App 后等待 2 秒，避免冷启动画面吞掉第一击，可用 `KOKO_PHONE_INITIAL_WAIT_MS=0..3000` 调整。坐标使用 0 到 1000 的归一化屏幕坐标，脚本会保存动作前后完整 PNG，并输出设备来源、设备、请求 App、实际前台包名、匹配结果、操作数和截图字节数。对 Redmi 等 USB 截图容易断链的设备，可在同一命令前增加 `KOKO_PHONE_SCREENRECORD=1`，必要时用 `KOKO_FFMPEG_PATH=/path/to/ffmpeg` 指定解码器。设置 `KOKO_PHONE_CHECK_LOCATION=true` 可把定位权限回执加入同一份视觉 smoke 输出，`KOKO_PHONE_GRANT_LOCATION=true` 才会授予权限。Android 15 的 ADB 默认输入通道只保证 ASCII。宿主需要输入中文时，在 `createAdbPhoneProvider` 注入 `inputText(text, context)`，接入剪贴板、ADB Keyboard 或其他已授权输入通道。没有注入时 Provider 会在发出坏命令前返回明确错误。真实业务走查仍需由上层负责授权、业务断言和脱敏。

Redmi 截图传输异常可以用 `KOKO_PHONE_DEVICE=c6fe3708 KOKO_REDMI_REPEAT=3 pnpm test:phone-transport-diagnostic` 做矩阵诊断。它按同一顺序测试 `exec-out screencap -p`、设备端文件写入后 `exec-out cat`、`shell -T screencap -p`、Base64 `screencap` 和 1 秒 H.264 `screenrecord`，每次记录 `get-state` 前后状态、退出码、耗时、完整 PNG 和画面尺寸。没有完整帧时命令返回非零退出码。Redmi K70 若在二进制截图回传时重置 USB，可使用 `KOKO_PHONE_SCREENCAP_BASE64=1 KOKO_PHONE_DEVICE=c6fe3708 KOKO_PHONE_DEVICE_KIND=real-device pnpm test:phone-live`，Base64 路径已在该设备拿到完整 PNG。需要先启动命令再连接手机时，增加 `KOKO_REDMI_WAIT_MS=600000`，设备出现在 ADB 后会自动开始矩阵。该诊断只判断设备与传输链路，不生成酒店业务结论。

最小任务绑定如下。`complete` 应连接你的模型客户端，租约必须由上层工位服务签发，不能从设备序列号临时拼接。

```js
import { createAdbPhoneProvider } from '@joyally/koko/src/phone/adb-phone-provider.mjs';
import { createStationPhoneAgent } from '@joyally/koko/src/phone-agent.mjs';

const provider = createAdbPhoneProvider({
  adbPath: process.env.KOKO_ADB_PATH,
  deviceId: process.env.KOKO_PHONE_DEVICE_ID,
});
const lease = {
  leaseId: process.env.KOKO_PHONE_LEASE_ID,
  deviceId: process.env.KOKO_PHONE_DEVICE_ID,
  providerId: provider.id,
};
const agent = createStationPhoneAgent({
  instructions: '先观察手机，再执行动作。动作后重新观察并报告阻塞状态。',
  lease,
  provider,
  complete: request => model.complete(request),
});

const result = await agent.generate('读取当前酒店 App 页面。');
```

这个示例只展示绑定关系。登录、定位授权、业务断言、截图脱敏和归还租约仍由上层任务服务负责。

## 部署自己的工位

以下命令使用当前仓库的源码。旧版 `v0.1.0` 只含 Worker。也可在源码目录运行 `npm install --global .`，将下文的 `node bin/koko.mjs` 换成 `koko`。

### 1. 初始化服务端

在服务所在机器执行一次。请使用独立的运行账户并把凭证保存在私有目录，勿提交到 Git。

```sh
node bin/koko.mjs init
```

生成的 `.koko/koko-config.json` 包含只读密码 `viewerToken` 和按工位 ID 分配的 `workers` 凭证。`.koko/worker-token` 仅包含 `local` 工位的凭证。已有 `.koko` 目录时命令会停止，避免覆盖配置。

### 2. 启动调度服务

发布用 Next.js 一体应用在同一个 HTTPS 进程提供 `/stations`、工位状态 API 和 Worker 的 WSS 入口。先构建应用，再启动服务。使用客户端信任的 TLS 证书及私钥，并确保访问地址在证书的有效范围内。

```sh
pnpm build:app
export KOKO_CONFIG_FILE="$PWD/.koko/koko-config.json"
export KOKO_TLS_CERT=/path/to/fullchain.pem
export KOKO_TLS_KEY=/path/to/private-key.pem
pnpm start:app
```

在本机测试时，可先用以下命令生成仅供回环地址使用的临时证书，再将上面的证书路径分别设为 `.koko/cert.pem` 和 `.koko/key.pem`。

```sh
openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj /CN=localhost \
  -addext subjectAltName=IP:127.0.0.1 -keyout .koko/key.pem -out .koko/cert.pem
```

默认监听 `127.0.0.1:8443`。跨机器使用时，设置 `KOKO_HOST` 为服务机的受控网络地址，按需设置 `KOKO_PORT`。使用证书对应的域名访问，并限制端口的访问来源。凭证配置仅在进程启动时读取。

### 3. 接入 Worker

在另一终端启动。使用上面的本机临时证书时，先执行 `export NODE_EXTRA_CA_CERTS="$PWD/.koko/cert.pem"`。异机部署时，只向每台工位分发自己的凭证文件，将下面的地址改成你的服务地址。使用私有 CA 时可用 `NODE_EXTRA_CA_CERTS` 指定 CA 证书文件。

```sh
export KOKO_SERVER='wss://127.0.0.1:8443/worker'
export KOKO_WORKER_ID=local
export KOKO_TOKEN_FILE="$PWD/.koko/worker-token"
# 可选，启动前取消下一行的注释以统计 Android 设备
# export KOKO_ADB_PATH="$(command -v adb)"
node bin/koko.mjs worker
```

不带参数的 `koko` 仍启动 Worker。已有兼容服务的用户可自行指定完整 WSS 地址。支持用 `KOKO_WORKSTATION_TOKEN` 注入凭证，文件优先。在 Ubuntu 上可用 systemd 分别管理服务和 Worker。

增加工位时，在配置的 `workers` 对象中添加一对工位 ID 和随机凭证，重启服务并配置对应 Worker。ID 限 1 至 80 个英文字母、数字、点、下划线或短横线。可以用 `openssl rand -hex 32` 生成独立凭证。每个 ID 只运行一个 Worker，重复注册会替换旧连接。

### 4. 查看状态

浏览器打开 `https://127.0.0.1:8443/stations`，用户名为 `viewer`，密码取自服务配置中的 `viewerToken`。`GET /api/stations` 供页面读取工位状态。部署适配器也可查询原有的 Manager 只读 API，按提示输入密码。使用本机临时证书时，给 curl 加上 `--cacert .koko/cert.pem`。

```sh
curl --user viewer https://127.0.0.1:8443/api/workers
```

- Worker 使用专属 Bearer 凭证连接 `/worker`，注册后发送心跳。服务收到第一条有效心跳后将状态从 `registered` 更新为 `online`。
- 断开连接或 45 秒未收到心跳时工位转为 `offline`，清除指标，保留最近心跳的服务端接收时间。状态存放在内存中，重启后由 Worker 自动重连恢复。凭证被拒绝后需修正配置并重新启动 Worker。
- 连接数仅统计 `adb devices` 中处于 `device` 状态的条目，不发送设备序列号。成功查询且没有匹配条目才上报 0。未配置 ADB、超时、输出无法识别或执行失败时，心跳与只读接口中的 connectedDevices 为 null，工位仍在线。任一在线工位未上报时，合计显示「—」。升级时先让读取端支持 null，再升级 Server，最后升级 Worker。旧 Server 会拒绝含 null 的心跳，旧 Worker 的零值无法区分查询失败。可调度容量目前固定为 0。

`node bin/koko.mjs server` 仍可启动轻量 Server，并提供旧的状态页、Manager API 和 WSS 接入。

## 开发

```sh
pnpm install --frozen-lockfile
pnpm build
pnpm test
```

本仓维护小可工位。`@joyally/koko` 提供 `koko` 命令、Server 和 Worker，[工位控制台](apps/stations) 随源码部署。运行工位无需克隆其他仓库。

手机和浏览器相关的通用包已迁至 [Joyally](https://github.com/youngjunning/joyally)，各自独立发版。现有 npm 包名、导入路径和 `koko-browser` 命令保持不变。

| 通用包 | 用途 |
| --- | --- |
| [`@joyally/agent-phone`](https://github.com/youngjunning/joyally/tree/main/packages/agent-phone) | 手机任务循环、设备 Provider 契约和视觉操作。 |
| `src/phone/adb-phone-provider.mjs` | Koko Station 的租约校验 ADB Provider，供 Phone Agent 宿主接入。 |
| [`@joyally/aliyun-cloud-phone`](https://github.com/youngjunning/joyally/tree/main/packages/aliyun-cloud-phone) | 阿里云无影云手机的会话、设备领取和释放。 |
| [`@joyally/agent-browser`](https://github.com/youngjunning/joyally/tree/main/packages/agent-browser) | Node.js 浏览器 Agent、浏览器适配器和 `koko-browser` 命令。 |
| [`@joyally/agent-browser-extension`](https://github.com/youngjunning/joyally/tree/main/packages/agent-browser-extension) | Chrome MV3 Agent、页面消息和 DOM 操作。 |

提交影响可发布包的改动时运行 `pnpm changeset`。由维护者运行 `pnpm changeset:version` 更新版本、更新日志和锁文件。待发布版本通过测试和打包检查后，由获授权的维护者运行 `pnpm changeset:publish`。

[MIT 许可证](LICENSE)
