# ARM (aarch64) 平台适配评估

> 结论：TOS 7 的 ARM64 支持**几乎完全由上游已经具备**。
> 本次 review 发现并修复了 **2 个会导致 ARM 包完全不可安装的硬阻塞**，
> 并补齐了 1 个架构校验缺口。新增 ARM 相关代码量极小。

---

## 1. 四套架构命名的对照（最易出错处）

同一件事在四个体系里有四种写法，是 ARM 适配最容易出错的地方：

| 体系 | x86_64 | ARM64 | 出现位置 |
|---|---|---|---|
| **TOS 平台标识** | `x86_64` | `aarch64` | `config.ini` 的 `platform` 字段；提交时门户也填这个 |
| **dpkg 架构** | `amd64` | `arm64` | `DEBIAN/control` 的 `Architecture` 字段 |
| **Node.js 发布架构** | `x64` | `arm64` | Node 官方 tarball 文件名；`node --print arch` |
| **Rust 编译目标** | `x86_64-unknown-linux-musl` | `aarch64-unknown-linux-musl` | `packages/finalize-fs/build.mjs` |
| **上游 Server 目标键** | `linux-x64-gnu` | `linux-arm64-gnu` | `stage:server --arch` 的取值 |

三者必须**成对一致**。任何一处错配的后果：

| 错配 | 后果 |
|---|---|
| `control` 写 `amd64`，内容是 arm64 | dpkg 拒绝安装：`package architecture (amd64) does not match (arm64)` |
| `config.ini` 写 `x86_64`，内容是 arm64 | 平台校验失败，包被拒（§16.1 platform value comparison） |
| `aria2c` 是 x64 但包标 arm64 | 安装成功但引擎无法执行，下载全链路失败 |

> **本仓库的实现**：`scripts/build-tos-package.mjs` 在打包时**同时改写**
> `config.ini` 的 `platform` 与 `DEBIAN/control` 的 `Architecture`，
> 因此不存在手写错配的可能。

---

## 2. 上游已具备的 ARM 能力（无需改动）

| 资产 | 证据 |
|---|---|
| `linux-arm64-gnu` 是受支持目标 | `scripts/server-runtime-dependencies.json` 的 `supportedTargets` |
| better-sqlite3 有 arm64 prebuild | `betterSqlite3PrebuildName()` → `linux-arm64.node`；prebuild 随 npm 包分发 |
| aria2 有 arm64 预编译产物 | `scripts/engine.lock.json` → `linux-arm64`（含 sha256） |
| finalize-fs 编译到 arm64 | `packages/finalize-fs/build.mjs` → `aarch64-unknown-linux-musl`（静态，无 glibc 依赖） |
| Node 官方有 arm64 发行版 | `nodejs.org/dist/.../node-v24.18.0-linux-arm64.tar.xz` |
| **上游 CI 已跑通 arm64** | fnOS / Synology 工作流在 `ubuntu-24.04-arm` 原生 runner 上构建 `--arch arm64 --libc gnu` |

**上游 CI 未覆盖的部分**：server-runtime 作业只冒烟测试 `linux-*-musl`，
`linux-arm64-gnu` 由 fnOS / Synology 链路间接覆盖（构建 + 校验，但不跑 server 冒烟）。

---

## 3. 本次 review 修复的 ARM 硬阻塞

### B-1：`DEBIAN/control` 的 Architecture 被硬编码为 `amd64`

**原状**：`packaging/tos/DEBIAN/control` 写死 `Architecture: amd64`，
构建脚本虽然计算了 `DPKG_ARCHITECTURES[platform]`，却**从未使用它**。

**后果**：ARM 包声明自己是 amd64 → dpkg 在 ARM 设备上直接拒绝安装。

**修复**：构建时按目标改写 `Architecture:` 字段，并在改写后断言其值
属于 `{amd64, arm64}`。

### B-2：`config.ini` 的 platform 被硬编码为 `x86_64`

**原状**：打包脚本有一行校验
`if (config.platform !== platform) throw ...`，
所以**构建 ARM 包会直接抛错**，且没有自动改写机制。

**后果**：无法产出 ARM 包。

**修复**：`platform` 字段改为**构建期特化**（与 `version` 同样的处理方式）：
仓库里的 `config.ini` 记录默认值 `x86_64`，打包时按目标写入。

### B-3：上游的架构校验只覆盖 `.node` 文件

`scripts/verify-server-package.mjs` 的 `native-binaries` 检查过滤
`entry.path.endsWith('.node')`，因此**不检查 `aria2c` 与 `motrix-finalize-fs`**。

**后果**：一旦暂存目录里混入错误架构的引擎，包能构建、能安装、能启动，
但每一笔下载都会失败 —— 属于最难排查的故障类型。

**修复**：
- 构建脚本：对 `depends/server/bin/aria2c` 与 `bin/motrix-finalize-fs` 断言 ELF `e_machine`；
- 校验脚本：对 `node`、`aria2c`、`motrix-finalize-fs` 三个可执行文件断言 ELF `e_machine`
  （x64 = 62，arm64 = 183）；
- 新增 3 项测试覆盖 ARM 正确 / ARM 包携带 x64 二进制 / ARM 包声明 amd64 三种情形。

---

## 4. ARM 构建的两种路径

### 路径 A：ARM64 原生构建主机（推荐，与上游 CI 一致）

```bash
pnpm install --frozen-lockfile
pnpm run fetch:engine -- --platform linux --arch arm64
MOTRIX_SKIP_ELECTRON_REBUILD=1 pnpm run build:server
pnpm run stage:server -- --platform linux --arch arm64 --libc gnu --strict
pnpm run build:tos -- --platform aarch64
```

- 产物：`release/tos/aarch64/motrix-tnas_aarch64.deb`
- 与 fnOS / Synology 的 arm64 CI 路径完全一致，无需额外处理
- 可用 `qemu-aarch64` + Docker 在 x86 主机上模拟（`ubuntu:22.04` 镜像 + `--platform linux/arm64`）

### 路径 B：从 x86_64 交叉构建（**已实测跑通**）

2026-12-20 在 x86_64 主机（Ubuntu 26.10）上完成了一次完整的交叉构建，
产出 `release/tos/aarch64/motrix-tnas_aarch64.deb`（46 MB），并通过
qemu-aarch64 模拟器完成了服务启动与端到端下载。

**真正的阻塞点不是架构探测，而是链接器。**
`scripts/ensure-server-finalize-fs.mjs` 用 `process.platform` / `process.arch`
（宿主架构）决定构建目标，这在 x86 主机上只会产出 `linux-x64/`。
但这**只是表象** —— 显式指定目标后，Cargo 仍然会调用宿主 `cc` 去链接，
而宿主的 x86 `ld.bfd` 不认识 aarch64 专属的链接选项：

```
/usr/bin/x86_64-linux-gnu-ld.bfd: unrecognized option '--fix-cortex-a53-843419'
```

Rust 工具链自带一个能处理所有目标的链接器 `rust-lld`，
把它指给 Cargo 即可，**无需安装任何 C 交叉工具链**。
`scripts/ensure-server-finalize-fs-cross.mjs`（新增）封装了这件事：
它只设置环境变量并校验产物架构，**上游 `packages/finalize-fs/build.mjs` 保持不变**。

```bash
rustup target add aarch64-unknown-linux-musl
pnpm install --frozen-lockfile
pnpm run fetch:engine -- --platform linux --arch arm64
MOTRIX_SKIP_ELECTRON_REBUILD=1 pnpm run build:server
# 关键：用 rust-lld 交叉链接，产出 packages/finalize-fs/dist/linux-arm64/
pnpm run build:tos:cross -- --platform linux --arch arm64
pnpm run stage:server -- --platform linux --arch arm64 --libc gnu --strict
pnpm run build:tos -- --platform aarch64
```

**实测结论（路径 B 的各项前提）**：

| 前提 | 实测结果 |
|---|---|
| `finalize-fs` 的依赖全是纯 Rust | ✅ 交叉编译 16 秒完成，产物 `static-pie linked` |
| 不需要 C 交叉工具链 | ✅ `rust-lld` 随 Rust 工具链自带 |
| `stage:server` 跨架构 staging | ✅ **一次通过**，上游的架构断言全部满意 |
| `assertServerExternalsResolve` 只解析不加载 | ✅ 跨架构安全 |
| `validateStagedNativeModules` 只读 ELF 头 | ✅ 跨架构安全 |
| better-sqlite3 的 arm64 prebuild | ✅ **随 npm 包分发**（`linux-arm64.node`，AArch64 确认） |
| aria2 的 arm64 预编译产物 | ✅ 静态链接，sha256 与 `engine.lock.json` 一致 |

> **建议**：正式发布走路径 A（与上游 CI 一致）；路径 B 用于快速验证与 CI 交叉作业。

---

## 5. ARM 平台特有的运行时注意点

| 项 | 说明 |
|---|---|
| **性能** | TOS 的 ARM 机型（如 Realtek RTD1296 / 4 核 A53）显著弱于 x86。aria2 做 BT 做种时 CPU 占用更高；`extra/aria2.conf` 已设 `bt-stop-timeout=0`、`summary-interval=0` 以降低开销 |
| **glibc 上限** | TOS 7 固定 glibc 2.35。**实测的四个内置二进制需求见下表**，`verify-tos-abi.mjs` 在打包时强制校验 |
| **JIT** | ARM64 的 JIT 同样需要可写可执行内存 → systemd **不可**启用 `MemoryDenyWriteExecute`（与 x86 同理） |
| **Node 预编译包** | 官方 `linux-arm64` 二进制为 aarch64，ELF machine = 183 ✓ |
| **aria2 预编译包** | `motrixapp/aria2` 的 `linux-arm64` 资产，与 x64 同样做静态链接校验 |

### 5.1 内置二进制的实测 ABI 需求（2026-12-20 实测）

**x86_64 与 aarch64 两个架构的实测结果完全一致**：

| 二进制 | 链接方式 | glibc | libstdc++ | 相对 TOS 7 上限（2.35 / 3.4.30） |
|---|---|---|---|---|
| `node` 24.18.0 | 动态 | 2.28 | 3.4.21 | 余量 7 / 9 个版本 ✓ |
| `aria2c` | **static-pie** | — | — | **零依赖** ✓ |
| `motrix-finalize-fs` | **musl 静态** | — | — | **零依赖** ✓ |
| `better-sqlite3` prebuild | 动态 | **2.34** | **3.4.29** | ⚠️ **仅余 1 个版本** |

> x64 与 arm64 的 `better-sqlite3` 预编译件来自同一次上游构建，
> 因此 ABI 需求完全相同（GLIBC_2.34 / GLIBCXX_3.4.29）。

> ⚠️ **最脆弱的一环是 better-sqlite3。** 它的预编译件要求 GLIBC_2.34 / GLIBCXX_3.4.29，
> 距 TOS 7 的 2.35 / 3.4.30 只差**一个**版本。只要上游把 better-sqlite3 升级到
> 在更新的 glibc 上构建的版本，TOS 7 就会在设备上**无法启动**，而构建机（glibc 2.39+）
> 完全看不出问题。
>
> `verify-tos-abi.mjs` 会对这种情况发出 WARN（距离上限 ≤ 1 个补丁位即告警），
> 让问题在**打包阶段**暴露，而不是在用户设备上。
>
> **ARM 平台的同构风险**：若 `linux-arm64.node` 的构建环境比 x64 更新，
> ARM 包会比 x86 包更早失效。ARM 包必须**单独**跑一次 `verify:tos:abi`，不能复用 x86 的结论。

---

## 6. 改动清单汇总

| # | 改动 | 文件 | 性质 |
|---|---|---|---|
| 1 | `Architecture:` 按目标改写 | `scripts/build-tos-package.mjs` | **ARM 阻塞修复** |
| 2 | `config.ini.platform` 按目标改写 | `scripts/build-tos-package.mjs` | **ARM 阻塞修复** |
| 3 | aria2c / finalize-fs 的 ELF 架构断言 | `scripts/build-tos-package.mjs` | 架构缺口修复 |
| 4 | 三个可执行文件的 ELF 架构断言 | `scripts/verify-tos-package.mjs` | 架构缺口修复 |
| 5 | glibc 2.35 / libstdc++ 版本上限校验 | `scripts/verify-tos-abi.mjs`（新增） | 风险 R1 收敛 |
| 6 | 3 项 ARM 测试用例 | `scripts/test-tos-package.mjs` | 回归保护 |
| 7 | `verify:tos:abi` 脚本入口 | `package.json` | 可用性 |
| 8 | 交叉链接器（`rust-lld`）封装 | `scripts/ensure-server-finalize-fs-cross.mjs`（新增） | 交叉构建 |
| 9 | `build:tos:cross` 脚本入口 | `package.json` | 可用性 |

**`src/` 仍为零改动。** 所有 ARM 差异都收敛在打包层。
上游 `packages/finalize-fs/build.mjs` 也未被修改 ——
交叉编译的支持是通过设置环境变量实现的。

---

## 7. ARM 验收清单

2026-12-20 已用 qemu-aarch64 模拟器完成 A1–A8 全部验证
（`qemu-user` + `qemu-user-binfmt` + `libc6-arm64-cross`）。

| # | 项 | 方法 | 状态 |
|---|---|---|---|
| A1 | 包的 `Architecture` 为 `arm64` | `dpkg-deb --field` | ✅ `arm64` |
| A2 | `config.ini.platform` 为 `aarch64` | 解包查看 | ✅ |
| A3 | 三个可执行文件均为 ELF machine 183 | `pnpm run verify:tos` | ✅ node / aria2c / finalize-fs 全 AArch64 |
| A4 | glibc 需求 ≤ 2.35 | `pnpm run verify:tos:abi` | ✅ 通过（2 条余量告警） |
| A5 | better-sqlite3 预编译件为 arm64 | 上游 `verify-server-package` | ✅ `linux-arm64.node` |
| A6 | aria2c 实际运行 | qemu 下 `aria2c --version` | ✅ `aria2 version 1.37.0-motrix.28` |
| A7 | 安装启动 | qemu 下启动服务端 | ✅ aria2 引擎 spawn → RPC 连接 746 ms → 监听 16802 |
| A8 | 端到端下载 | 模拟器内真实下载 | ✅ 任务创建 → downloading → finalizing → **completed**，文件落盘 |

**A8 之外的额外验证**：

- node 在模拟器下报告 `arch: arm64`，better-sqlite3 ARM prebuild 读写自检 **OK**；
- `motrix-finalize-fs` 在模拟器下退出码 0；
- 启动 shim **零架构假设**（`grep x86_64\|amd64\|aarch64` 无命中）；
- 模拟器测试后清理：零残留进程、零残留监听端口。

> **尚未覆盖**：TOS 平台自身的安装流程（`dpkg -i` 后由平台注册 unit、
> 创建共享文件夹、替换 `${ip}`）。这些与架构无关，已在 x86 侧单独验证。

---

## 8. 资源开销预估（单架构包）

| 组成 | 体积估算 |
|---|---|
| Node 24 运行时（仅 `bin/node` + LICENSE） | ~110 MB |
| Server 产物（dist + node_modules + 插件） | ~50–80 MB |
| aria2 + finalize-fs | ~15 MB |
| 前端 `webui.bz2` | ~3 MB |
| **合计** | **约 180–210 MB** |

x86_64 与 aarch64 各自产出一个独立包，**不合并为多架构包**
（§4.2.4：平台按架构分别提交，平台校验 `platform` 字段）。
