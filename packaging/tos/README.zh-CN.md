# Motrix for TNAS

| | |
|---|---|
| 应用名称 | Motrix for TNAS |
| 发布者 | Robert Lee |
| 软件包名 | `motrix-tnas`（Debian 包名，不能含空格） |
| 版本 | 2.7.1 |

Motrix 是一款简洁易用的全功能下载管理器，支持 HTTP、FTP、BitTorrent 和磁力链接。
本软件包将 Motrix **服务端**、Web 界面与内置下载引擎作为 TOS 7 原生服务安装。

本软件包采用 TOS 7 的 Deb 单包模式。所有运行时依赖——Node.js 运行时、`aria2`
引擎与文件系统辅助程序——都已打包在软件包内部，因此**安装过程不会下载任何依赖**。

## 在设备上安装

软件包通过**平台官方应用 API** 安装，不需要 SSH，也不需要手工执行 `dpkg`：

```bash
export TOS_PASSWORD='<设备账号密码>'

pnpm run install:tos -- --host 192.168.3.50 --platform x86_64
```

安装器会登录平台、校验软件包校验和、分块上传、确认安装，并检查服务是否真的
起来了。完整流程（含卸载与验收清单）见
[INSTALL.zh-CN.md](./INSTALL.zh-CN.md)（英文版：[INSTALL.md](./INSTALL.md)）。

| 命令 | 作用 |
|---|---|
| `pnpm run install:tos` | 上传并安装软件包 |
| `pnpm run install:tos:status` | 查询平台侧记录的安装状态 |
| `pnpm run install:tos:verify` | 验收：应用是否正常应答 |
| `pnpm run install:tos:uninstall` | 卸载应用 |

## 访问应用

点击桌面图标会通过平台通用代理通道在新标签页打开 Web 界面（TNAS Online 远程访问
同样会转发该通道）：

```text
http://<nas-ip>:8181/v2/proxy/motrix-tnas/
```

安装时安装包会把 `nginx/motrix-tnas.conf` 软链到 `/etc/nginx/conf.d/`，卸载时移除。
该配置声明两个指向同一后端（`127.0.0.1:16802`）的路径：`^~ /v2/proxy/motrix-tnas/`
（对外发布路径，`^~` 防止被平台正则 `^/v2/` 抢走）与 `^~ /motrix-tnas/`（直连兼容路径）。
服务端仍监听 `16802` 端口，因此 `http://<nas-ip>:16802/` 作为直连入口依然可用。
配置同时传递 `X-Forwarded-Proto $scheme`，保证经 TNAS Online 的 HTTPS 访问下
WebSocket 与 Secure Cookie 正常。之所以用反向代理而非平台 socket 模式，是因为上游
NAS 身份枚举是封闭的、TOS 又没有会话校验 API；普通代理无需改动上游源码。该路由
**不会**继承 TOS 登录态，Web UI 仍需用操作者令牌解锁。

应用使用**操作者令牌（operator token）**保护自身控制面，它是解锁 Web UI 的凭据。

| | |
|---|---|
| 默认密码 | `tnastnas` |
| 存放位置 | `/usr/local/motrix-tnas/data/operator-token`（权限 `0600`） |

启动器会在首次启动时把默认密码写入令牌文件，因此装完即可直接解锁。已存在的令牌
**永不被覆盖**，所以你自己改过的密码在重启与升级后都会保留。

读取当前密码：

```bash
sudo cat /usr/local/motrix-tnas/data/operator-token
```

将令牌粘贴到解锁界面。可在**设置 → 高级 → 访问密码**中修改，也可从命令行修改：

```bash
cd /usr/local/motrix-tnas/depends/server
MOTRIX_DATA_DIR=/usr/local/motrix-tnas/data PORT=16802 \
  ./depends/node/bin/node dist/server/motrix-admin.mjs token set
```

> 默认密码是私有 NAS 场景下的便利做法。若应用会被局域网内其他设备访问，请先修改。
> 若要换用其他默认值，在首次启动前修改 `motrix-tnas.env` 中的
> `MOTRIX_TOS_DEFAULT_TOKEN`。

> TOS 无法拦截直达应用端口的流量，因此由应用自行完成鉴权。访问需要操作者令牌，
> 而非 NAS 账号。

## 下载目录

下载内容写入共享文件夹 —— 它会出现在 TNAS 文件管理器中，也可通过 SMB 访问：

```text
/Volume<N>/motrix-tnas/downloads
```

启动器会在运行时解析真实卷号；若文件夹不存在，会调用平台工具 `ter_share_add` 创建，
因此卷号不会出现在任何配置文件中。

默认情况下，每个可写的 `/Volume<N>` 根目录都是允许的保存位置，
因此 Web 界面中的文件夹选择器可以访问任意数据卷。`postinst` 以 root 身份为
`motrix-tnas` 账号授予每个卷根的写权限；启动器在运行时根据实际可写情况
动态生成 `MOTRIX_ALLOWED_SAVE_DIRS`。直接在卷根下新建的文件夹立即可用。

TOS 共享文件夹（如 `public`、`Media`、`Download`）是独立的 btrfs 子卷，
权限由平台管理，普通 ACL 对子卷根不生效。若需保存到这类文件夹，
请在 TOS 的共享文件夹设置中为本应用授予写入权限。

如需缩小范围，请在 `/usr/local/motrix-tnas/motrix-tnas.env` 中显式设置
两个变量（允许列表用冒号分隔）并重启服务：

```ini
MOTRIX_DEFAULT_SAVE_DIR=/Volume1/motrix-tnas/downloads
MOTRIX_ALLOWED_SAVE_DIRS=/Volume1:/Volume2:/Volume3
```

## 权限声明

| 权限 | 用途说明 |
|---|---|
| 网络：端口 `8181`（平台 nginx） | Web 界面路由 `/motrix-tnas/`，代理到应用 |
| 网络：端口 `16802` | Web 界面、操作者 API 与事件流（直连入口） |
| 网络：端口 `16801` | MDXP 客户端配对监听（默认仅监听本机） |
| 文件系统：`/usr/local/motrix-tnas/data` | 任务数据库、设置、操作者令牌、插件状态 |
| 文件系统：`/usr/local/motrix-tnas/logs` | 轮转的应用日志 |
| 文件系统：`/usr/local/motrix-tnas/depends` | 只读的内置运行时与引擎 |
| 用户：`motrix-tnas`（系统用户） | 隔离的服务运行账号，由平台创建 |
| 共享文件夹：`downloads`（读写） | 已完成与进行中的下载内容 |

应用以专用的 `motrix-tnas` 账号运行，对系统只读。它不会以 root 运行，
也不会写入 `/etc`、`/boot` 或 `/usr`。

## 应用声明的运行时文件清单

应用运行时创建的全部文件与目录：

| 路径 | 用途 | 格式 | 创建时机 | 增长上限 / 轮转 | 生命周期 |
|---|---|---|---|---|---|
| `data/motrix.db` | 任务数据库、设置、插件状态、活动日志 | SQLite | 首次启动 | 随任务数增长；WAL 自动检查点 | 持久化 —— 重启与升级后保留 |
| `data/operator-token` | 控制面的机器所有者凭据 | 文本，单行 | 首次启动 | 固定大小 | 持久化 —— 重启与升级后保留 |
| `data/settings.json` | 解析后的应用设置 | JSON | 首次启动，配置变更时重写 | < 1 MB | 持久化 —— 重启与升级后保留 |
| `data/aria2.session` | 断点续传所需的引擎会话状态 | 文本 | 引擎启动时 | < 10 MB | 持久化 —— 重启与升级后保留 |
| `data/aria2-owner.json` | 引擎进程归属记录 | JSON | 引擎启动时 | 固定大小 | 持久化 —— 启动时重新生成 |
| `data/tracker.json` | Tracker 订阅存储 | JSON | 首次启动 | < 1 MB | 持久化 —— 重启与升级后保留 |
| `data/plugin-security.json` | 插件来源与信任决策缓存 | JSON | 首次启动 | < 1 MB | 可重新生成 —— 可安全删除 |
| `data/secrets.lockbox` | 加密的插件密钥 | 二进制 | 首次启动 | 32 字节 | 持久化 —— 重启与升级后保留 |
| `data/torrents/` | 种子元数据缓存 | 二进制 | 下载种子时 | 受种子数量限制 | 可重新生成 —— 可安全删除 |
| `data/media/` | 合并下载的媒体元数据 | 二进制 | 下载媒体时 | 受任务数量限制 | 可重新生成 —— 可安全删除 |
| `data/media-selections/` | 待定媒体选择记录 | JSON | 下载媒体时 | 受任务数量限制 | 可重新生成 —— 可安全删除 |
| `data/plugins/` | 已安装插件、状态与审计日志 | 混合 | 安装插件时 | 受已安装插件数量限制 | 持久化 —— 重启与升级后保留 |
| `data/plugin-audit/` | 插件钩子审计流水 | NDJSON | 插件钩子执行时 | 仅追加；由插件运行时裁剪 | 持久化 —— 重启与升级后保留 |
| `data/binaries/` | 按需安装并校验的辅助程序（例如 FFmpeg） | 二进制 | 按需 | 受已安装工具数量限制 | 可重新生成 —— 可安全删除 |
| `data/bridge/` | 客户端配对注册表、桥接状态与实例标识 | JSON | 首次客户端配对时 | < 1 MB | 持久化 —— 重启与升级后保留 |
| `data/.motrix-server-bridge-owner.json` | 桥接归属记录 | JSON | 启动时 | 固定大小 | 持久化 —— 启动时重新生成 |
| `data/geoip/` | GeoIP 数据库缓存 | 二进制 | 首次 GeoIP 查询时 | 约 10 MB | 可重新生成 —— 可安全删除 |
| `data/home/` | 服务账号的运行时 home 目录 | 目录 | 首次启动 | 很小 | 临时 —— 按需重新生成 |
| `data/tmp/` | 临时文件、媒体分段、进行中的分片 | 混合 | 按需 | 受可用空间限制；任务结束即移除 | 临时 —— 自动清理 |
| `data/downloads/` | 仅在共享文件夹尚未创建时使用的下载回退目录 | 混合 | 下载时 | 受存储池限制 | 可重新生成 —— 可安全删除 |
| `logs/` | 预留的文件日志目录；当前服务日志写入 journal | 目录 | 安装时 | 启用文件日志前为空 | 卸载时移除 |
| `/Volume<N>/motrix-tnas/downloads/` | 已完成与进行中的下载内容 | 混合 | 下载时 | 受存储池限制 | **用户业务数据 —— 永不自动删除** |

systemd journal 同时记录服务的标准输出与标准错误：

```bash
journalctl -u motrix-tnas
```

## 卸载

在开发机上通过平台 API 卸载：

```bash
export TOS_PASSWORD='<设备账号密码>'
pnpm run install:tos:uninstall -- --host 192.168.3.50
```

在设备上直接卸载：

```bash
sudo dpkg --purge motrix-tnas
```

应用会停止，运行时数据与日志被删除，共享下载文件夹保持不变。操作者令牌随运行时
数据一并删除；若需要保留任务列表，请在卸载前备份。

## 从源码构建

软件包需在与目标架构一致的 Linux 主机上构建，且必须先完成服务端产物暂存：

```bash
pnpm install --frozen-lockfile
pnpm run fetch:engine -- --platform linux --arch x64
MOTRIX_SKIP_ELECTRON_REBUILD=1 pnpm run build:server
pnpm run stage:server -- --platform linux --arch x64 --libc gnu --strict
pnpm run build:tos -- --platform x86_64
```

ARM 设备请将 `x64` 替换为 `arm64`，`x86_64` 替换为 `aarch64`。
每次构建只产出一个架构的软件包，其中仅包含该架构的二进制文件。
软件包架构与 `config.ini` 的 `platform` 字段均由构建目标推导，二者不可能失配。

在 x86_64 主机上构建 ARM64 包时，还需为目标架构编译文件系统辅助程序
（上游该组件默认跟随宿主架构）：

```bash
rustup target add aarch64-unknown-linux-musl
pnpm run build:tos:cross -- --platform linux --arch arm64
```

该辅助程序使用 Rust 工具链自带的链接器来编译目标架构的二进制。
系统链接器无法链接异构架构产物，而此方式无需额外安装交叉编译工具链。
必须在 `stage:server` 之前执行 —— 暂存阶段会在目标架构目录下查找该组件。

构建过程会校验已暂存的服务端产物、核对固定版本的 Node.js 校验和、
确认每个内置可执行文件的架构与目标一致且能在 TOS 7 用户态运行，
并在报告成功之前依据 TOS 规范校验最终软件包。

## 故障排查

| 现象 | 处理方式 |
|---|---|
| 服务无法启动 | 执行 `journalctl -u motrix-tnas`；启动器会报告缺失的运行时或不可写的数据目录 |
| 解锁界面拒绝令牌 | 读取当前文件；其他部署的令牌永远无效。多次失败后请等待一分钟 |
| 下载被拒绝 | 所选目录不在 `MOTRIX_ALLOWED_SAVE_DIRS` 范围内；检查 `motrix-tnas.env` 中的取值 |
| 选择共享文件夹提示"不可写" | TOS 共享文件夹是平台管理的 btrfs 子卷：请在 TOS 共享文件夹设置中为本应用授予写权限，或改用直接在卷根下新建的文件夹 |
| 内置引擎无法运行 | 在目标系统上执行 `ldd /usr/local/motrix-tnas/depends/server/bin/aria2c`，确认没有缺失的库 |
