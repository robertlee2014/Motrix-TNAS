# 在 TOS 7 设备上安装 Motrix for TNAS

本文件描述的流程用**平台官方应用 API** 把 `motrix-tnas` 安装到 TNAS 上，
不依赖 SSH、不依赖 `dpkg`，也不需要在设备上手工操作。

安装器是仓库内的一个脚本，它只做三件事：登录平台、上传软件包、确认安装。

| | |
|---|---|
| 安装器 | `scripts/install-tos-device.mjs` |
| 协议层 | `scripts/lib/tos-device-api.mjs` |
| 运行要求 | Node.js 18 或更高，无第三方依赖 |
| 应用包 | `release/tos/<platform>/motrix-tnas_<platform>.deb` |

---

## 1. 前置条件

| 项 | 要求 |
|---|---|
| 设备 | TNAS / TOS 7.0 或更高，x86_64 或 aarch64 |
| 账号 | 一个能安装应用的设备账号（默认 `robert-lee`） |
| 软件包 | 与设备架构一致的 `.deb` 及其 `.sha256` 校验文件 |
| 网络 | 开发机能访问设备的 Web 端口 `8181` |

架构与包的对应关系：

| 设备架构 | `--platform` | 软件包 |
|---|---|---|
| x86_64 | `x86_64` | `release/tos/x86_64/motrix-tnas_x86_64.deb` |
| ARM64 | `aarch64` | `release/tos/aarch64/motrix-tnas_aarch64.deb` |

---

## 2. 一条命令装完

```bash
export TOS_PASSWORD='<设备账号密码>'

pnpm run install:tos -- \
  --host 192.168.3.50 \
  --platform x86_64
```

不带 `--package` 时，安装器按 `--platform` 自动在三个位置查找软件包：
当前目录的 `release/tos/<platform>/`、仓库根目录的 `release/tos/<platform>/`，
以及仓库上一级的 `release/tos/<platform>/`。

密码只从环境变量读取，**不会**出现在命令行、进程列表或历史记录里。

安装器会依次完成：

1. 登录平台（必要时处理图形验证码）
2. 校验软件包的 SHA-256
3. 按 10 MB 一块上传
4. 等待平台解析出应用元数据
5. 调用 `/app/install/manual` 确认安装
6. 轮询应用端口，确认服务真的起来了

成功后输出：

```text
  parsed: Motrix for TNAS (Robert Lee) version 2.7.1
  confirming on /Volume1
  the package is installed
  the application answers on port 16802 (Motrix for TNAS)
  open http://192.168.3.50:16802/ to reach it
```

---

## 3. 命令参考

### 3.1 `install`（默认命令）

上传并安装软件包。

| 选项 | 默认值 | 说明 |
|---|---|---|
| `--host` | 必填 | 设备地址 |
| `--port` | `8181` | 平台 Web 端口 |
| `--username` | `robert-lee` | 设备账号 |
| `--package` | 自动查找 | `.deb` 路径 |
| `--platform` | `x86_64` | 软件包架构，可选 `aarch64` |
| `--checksum` | `<package>.sha256` | 校验文件路径 |
| `--app-id` | `motrix-tnas` | 应用标识 |
| `--app-port` | `16802` | 应用端口，用于安装后探测 |
| `--timeout` | `300` | 等待平台的秒数 |
| `--json` | 关闭 | 以 JSON 输出结果 |

### 3.2 `status`

报告平台侧记录的安装状态。

```bash
pnpm run install:tos:status -- --host 192.168.3.50
```

### 3.3 `verify`

验收：既查平台记录，也查应用本身。

```bash
pnpm run install:tos:verify -- --host 192.168.3.50
```

它检查四件事：应用是否已安装、平台是否认为服务在运行、
应用端口 `16802` 是否应答、页面标题是否为 `Motrix for TNAS`。
任何一项不满足都会以非零退出码报错。

### 3.4 `uninstall`

通过平台 API 卸载应用（等价于设备上的 `dpkg --purge`）。

```bash
pnpm run install:tos:uninstall -- --host 192.168.3.50
```

共享下载目录里的业务数据不会被删除。

---

## 4. 图形验证码

平台在密码错误次数过多时会要求图形验证码。此时安装器会：

1. 把验证码图片保存到临时目录并打印路径；
2. 在终端等待输入验证码；
3. 提交验证码并重试登录。

验证码有效期约 20 秒，超时会换一张新图，最多重试 8 次。

无人值守场景可以预先把答案放进环境变量：

```bash
export TOS_VERIFY_CODE=8F3K
pnpm run install:tos -- --host 192.168.3.50
```

---

## 5. 平台 API 速查

安装器使用的端点：

| 用途 | 调用 |
|---|---|
| 登录 | `POST /v2/login`，body `{username, password}`，密码用响应头 `X-Rsa-Token` 的公钥做 RSA/ECB/PKCS1v1.5 加密后 base64 |
| 上传分块 | `POST /app/install/info`，multipart，字段 `chunks` / `chunk` / `total_size` / `time_stamp` / `upload_path` / `file_hash` / `chunk_hash` / `file` |
| 解析状态 | `GET /app/install/info/status?task_id=<id>` |
| 确认安装 | `POST /app/install/manual`，body `{app_id, install_path, upload_path}` |
| 应用详情 | `GET /app/info/<appid>` |
| 是否运行 | `GET /app/is_running/<appid>` |
| 启动 / 停止 | `PUT /app/start/<appid>` / `PUT /app/stop/<appid>` |
| 卸载 | `DELETE /app/remove`，body `{"app_id": "<appid>"}` |

所有 `/app/*` 请求都要带 `X-Csrf-Token` 头（登录时下发的 Cookie 值）。

平台接管的部分：解包、创建 `motrix-tnas` 用户、注册 systemd unit、
创建桌面图标（各语言 `.oexe`）、`${ip}` 替换、启停服务。

---

## 6. 排障

| 现象 | 原因与处置 |
|---|---|
| `the platform answered HTTP 502` | `Application.sock` 变成了陈旧 inode，nginx 连不上。重启设备上的 `application` 服务让 socket 重建，之后重跑安装命令 |
| `the platform refused the request`（403） | 会话过期或账号没有安装权限。安装器会在上传阶段自动重登一次；仍失败则确认账号权限 |
| `login failed: ... verification code` | 平台要求验证码，按第 4 节处理 |
| `the platform did not hand out a public key` | 请求没打到平台端口上。确认 `--port` 与设备 Web 端口一致 |
| `the application does not answer on port 16802` | 包已装上但服务没起来。在设备上执行 `journalctl -u motrix-tnas` 看日志 |
| `the document title is ... expected "Motrix for TNAS"` | 端口上响应的不是本包，或旧版本还在跑。先 `uninstall` 再 `install` |
| `the checksum does not match` | 软件包与校验文件不是同一次构建产出的。重新生成软件包后再传 |

> 设备上的 `systemctl` 写操作（`daemon-reload`、`restart`）会因
> `polkit-agent-helper-1` 缺少 setuid 而要求交互认证。
> 走平台的 `/app/start`、`/app/stop` 端点可以绕过这一点。

---

## 7. 验收清单

安装完成后逐条确认：

| # | 检查 | 命令或方法 |
|---|---|---|
| 1 | 包已注册 | `dpkg -l motrix-tnas` 显示 `ii` |
| 2 | 服务在跑 | `systemctl is-active motrix-tnas`（或平台"应用"页显示运行中） |
| 3 | 端口在听 | `ss -lntp \| grep 16802` |
| 4 | 桌面图标 | `/Volume<N>/@desktop/Motrix for TNAS.<lang>.oexe` |
| 5 | 共享目录 | `/Volume<N>/motrix-tnas/downloads` 存在且可写 |
| 6 | 标题正确 | 浏览器打开 `http://<ip>:16802/`，标签页显示 `Motrix for TNAS` |
| 7 | 鉴权生效 | 未登录时接口返回 401；用默认口令 `tnastnas` 可解锁 |
| 8 | 真实下载 | 建一个任务，确认文件落到共享目录 |

第 1、2、4、5 条依赖设备上的 shell，第 3、6、7、8 条用
`pnpm run install:tos:verify` 可以覆盖一部分，其余在浏览器里确认。

---

## 8. 相关文档

| 文件 | 内容 |
|---|---|
| `packaging/tos/README.md` | 应用本身的说明：端口、数据目录、权限声明、卸载 |
| `packaging/tos/ARM-PORTING.md` | ARM64 交叉编译细节 |
| `packaging/tos/FORK-UPDATE.md` | 跟随上游更新的流程 |
| `docs/TOS-PORTING-PLAN.md` | 完整的移植计划书与验证记录 |
