# 小可工位

用自己的电脑和手机搭建一套工位，供团队做体验走查和真机测试。工位上的 Worker 主动连接你部署的服务，浏览器打开状态页就能看到哪些工位在线、各自连接了多少台 Android 设备。

## 先在本机跑起来

需要 Node.js 22.13 或更新版本、pnpm 10.34.4 和支持 `req -addext` 的 OpenSSL。首次体验无需手机、账号或已有服务。

```sh
git clone https://github.com/youngjunning/koko.git
cd koko
pnpm install --frozen-lockfile
pnpm start
```

此命令先构建 Next.js 应用。等终端显示「本机工位已上线」，打开它给出的本机 `/stations` 地址。列表里应有一条在线的 `local` 工位，最近心跳每 15 秒更新。按 Ctrl+C 退出。

这会启动 Server 和 Worker，使用临时证书和凭证通过 WSS 通信。演示只监听 127.0.0.1，另开一个仅本机可见的免登录 Next.js 预览。本机其他用户也可能看到这台电脑的 CPU 和内存使用率。演示不读取部署配置，也不探测设备，连接数为 0。正常退出时清理临时文件。

## 系统关系

```mermaid
flowchart LR
  people[测试人员] -->|查看状态| console[控制台]
  console -->|查询状态| server[调度服务 Server]
  server -->|节点状态| console
  console -.->|领用与接管| server
  worker[执行节点 Worker] -->|WSS 注册与心跳| server
  worker -->|ADB 统计 Android 连接数| pool[设备池]
  agent[业务系统或 Agent] -.->|提交任务| api[任务接口]
  api -.->|申请设备| server
  server -.->|独占分配与授权| worker
  worker -.->|操作与核验| pool
  pool -.->|操作结果| worker
  worker -.->|回传证据| server
  server -.->|结果与释放回执| api
  api -.->|返回结果| agent
  server -.->|回看结果| console
```

实线是可以在当前源码中运行的部分，虚线是计划中的任务流程。目标是让人或 Agent 按任务领用设备、执行操作、核对结果，再释放给下一项任务。设备池规划覆盖 Android 真机、Android 虚拟机和 iOS 真机。当前调度服务只负责节点认证、心跳和状态查询，控制台只读。任务接口、设备领用、远程控制、回放与 iOS 接入仍在规划中。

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
- 连接数仅统计 `adb devices` 中处于 `device` 状态的条目，不发送设备序列号。未配置 ADB、超时或执行失败时均上报 0。可调度容量目前固定为 0。

`node bin/koko.mjs server` 仍可启动轻量 Server，并提供旧的状态页、Manager API 和 WSS 接入。

## 开发

```sh
pnpm install --frozen-lockfile
pnpm build
pnpm test
```

本仓使用 pnpm workspace 维护小可工位、无影云手机客户端以及手机、Node 浏览器和浏览器扩展 Agent。模型、设备 Provider 和应用宿主由调用方按各包的公开接口接入。

| npm 包 | 用途 |
| --- | --- |
| `@joyally/koko` | 使用 `koko` 命令运行工位 Server、Worker 和本地示例。 |
| [`@joyally/agent-phone`](packages/agent-phone) | 手机任务循环、设备 Provider 契约和视觉操作。 |
| [`@joyally/aliyun-cloud-phone`](packages/aliyun-cloud-phone) | 阿里云无影云手机的会话、设备领取和释放。 |
| [`@joyally/agent-browser`](packages/agent-browser) | Node.js 浏览器 Agent、浏览器适配器和 `koko-browser` 命令。 |
| [`@joyally/agent-browser-extension`](packages/agent-browser-extension) | Chrome MV3 Agent、页面消息和 DOM 操作。 |

各包分别发版。只需要领取和控制无影实例时，应用安装 `@joyally/aliyun-cloud-phone`。`@joyally/agent-phone` 单向依赖无影包，支持通过 `createAliyunCloudPhoneRuntime(session)` 接收已有无影会话。它也支持通过 `createVisualPhoneRuntime({ provider })` 接入其他设备。应用负责释放租约，仓库级测试验证两个包的组合。

提交影响可发布包的改动时运行 `pnpm changeset`。由维护者运行 `pnpm changeset:version` 更新版本、更新日志和锁文件。待发布版本通过测试和打包检查后，由获授权的维护者运行 `pnpm changeset:publish`。

[MIT 许可证](LICENSE)
