# 小可工位

小可工位的常驻 Worker。它通过 WSS 连接由部署方配置的兼容服务，建立连接后注册工位、发送心跳，并在断线时重连。当前版本上报零设备容量。

## 安装

需要 Node.js 22 或更新版本。

```sh
npm install --global https://codeload.github.com/youngjunning/koko/tar.gz/refs/tags/v0.1.0
koko --version
```

## 运行

将示例地址和工位 ID 替换为部署方提供的值，将 Worker 凭证存入仅运行账户可读的文件。

```sh
export KOKO_SERVER='wss://example.com/worker'
export KOKO_WORKER_ID='example-worker'
export KOKO_TOKEN_FILE="$HOME/.config/koko/worker-token"
koko
```

`KOKO_SERVER` 接受完整的 WSS 地址。`KOKO_TOKEN_FILE` 从本地文件读取凭证，也可由部署环境注入 `KOKO_WORKSTATION_TOKEN`。在 Ubuntu 上可由 systemd 注入配置并管理进程。

## 开发

```sh
npm ci
npm run build
npm test
```

测试使用本地 WSS 服务和临时凭证，需要带 OpenSSL 的开发环境。

许可证为 [MIT](LICENSE)。
