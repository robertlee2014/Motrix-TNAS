# Motrix 上游同步与 TOS 适配维护手册

> 面向维护者：说明如何把上游 `agalwood/Motrix` 的更新同步进本 fork，
> 并保证 TOS 适配始终可用。

---

## 1. 架构前提：为什么同步成本低

TOS 适配遵循**零上游改动**原则，因此与上游的冲突面被压缩到最小：

| 目录 | 与上游的关系 | 同步时的冲突风险 |
|---|---|---|
| `src/` | **完全等同上游**，本次适配零改动 | 无 |
| `packaging/tos/` | **纯新增**，上游不存在该目录 | 无 |
| `scripts/build-tos-package.mjs` | 纯新增 | 无 |
| `scripts/verify-tos-package.mjs` | 纯新增 | 无 |
| `scripts/verify-tos-abi.mjs` | 纯新增 | 无 |
| `scripts/test-tos-package.mjs` | 纯新增 | 无 |
| `scripts/tos-runtime.lock.json` | 纯新增 | 无 |
| `packaging/fnos/`、`packaging/synology/` | fork 自带的既有 NAS 适配 | 与本手册无关，但同样需要维护 |
| `.gitattributes` | 追加了 6 行 TOS 规则 | **低**（追加在既有内容之后） |
| `package.json` | 追加了 4 个 script 条目 | **低**（追加在 `scripts` 对象末尾） |

**结论**：上游更新时，需要人工介入的文件只有 `.gitattributes` 与 `package.json`
两个，且都是**尾部追加**，冲突时保留双方条目即可。

---

## 2. 同步流程

### 2.1 准备

```bash
# 1. 确认工作区干净
git status

# 2. 记录当前适配基线（用于回归对比）
git tag -f tos-adapter/v2.7.1
git rev-parse HEAD
```

### 2.2 拉取上游

```bash
# 上游仓库
git remote -v
git fetch upstream --tags

# 查看将要合并的范围
git log --oneline HEAD..upstream/main
```

> **分支约定**：上游开发在 `main`，冻结的 `master` 是旧版 Electron 22/Vue 2 应用，
> **永远不要向 `master` 合并**。

### 2.3 合并上游

推荐 **rebase**（保持线性历史，便于未来反复同步）：

```bash
git checkout -b sync/upstream-$(date +%Y%m%d)
git rebase upstream/main
```

冲突时按以下优先级解决：

1. `src/` 内的冲突 → **一律接受上游版本**。TOS 适配不改 `src/`，
   若此处有冲突，说明有人误改了上游代码，应当拒绝而不是合并。
2. `package.json` → 保留双方 script 条目。
3. `.gitattributes` → 保留双方规则段落。
4. `packaging/tnos/`、`packaging/fnos/`、`packaging/synology/` → 保留本 fork 版本。

### 2.4 合并后必做验证

```bash
# 1. 上游质量门（与上游 CI 一致）
pnpm install --frozen-lockfile
pnpm run lint
pnpm exec tsc --noEmit
pnpm test

# 2. 适配自检
pnpm run test:tos

# 3. 确认零改动承诺仍然成立
git diff upstream/main --stat -- src/    # 必须为空
```

> `git diff upstream/main --stat -- src/` 为空，是"零改动"承诺的**机器可验证断言**。
> 若非空，说明适配层侵入了上游代码，必须回退。

### 2.5 重新构建 TOS 包

上游变更可能影响 Server 产物、依赖树或原生模块，因此**每次同步后都必须重新打包**，
不能复用旧的 `.deb`：

```bash
pnpm run fetch:engine -- --platform linux --arch x64
MOTRIX_SKIP_ELECTRON_REBUILD=1 pnpm run build:server
pnpm run stage:server -- --platform linux --arch x64 --libc gnu --strict
pnpm run build:tos -- --platform x86_64
```

### 2.6 版本号策略

TOS 平台的版本比较是**逐段数字比较**，`2.7.10` > `2.7.9`。因此：

- 包版本跟随上游 `package.json` 的 `version`（构建时从 `config.ini` 同步到
  `DEBIAN/control`，二者不会失配）。
- 适配层自身的修订（仅打包逻辑变化、Server 产物未变）用第四段或 Debian revision
  表达，例如 `2.7.1-1`。
- **版本必须严格递增**，否则老用户收不到更新提示（§4.2.1）。

### 2.7 需要重新审视上游变更的清单

以下类型的上游变更会**实质影响 TOS 适配**，同步时必须逐条核对：

| 上游变更类型 | 影响 | 核对方式 |
|---|---|---|
| `MOTRIX_*` 环境变量契约增删/改名 | 启动 shim 的导出可能失效 | 对比 `src/server/` 中的环境变量清单 |
| `MOTRIX_AUTH_MODE` 取值变化 | operator 分支可能不再命中 | 检查 `src/server/platform/*/runtime.ts` |
| Server 运行时目录结构变化 | `depends/server/` 布局假设失效 | 检查 `scripts/server-runtime-dependencies.json` |
| **原生依赖（better-sqlite3）版本升级** | **prebuild 的 glibc 需求可能越过 TOS 7 上限** | **必须跑 `pnpm run verify:tos:abi`；当前已用 2.34/3.4.29，距上限仅 1 个版本** |
| Node 最低版本要求变化 | 内置 Node 版本需同步 | 检查 `scripts/stage-server-app.mjs` 的 `engines` |
| aria2 引擎版本升级 | `scripts/engine.lock.json` 需重新 pin | 运行 `fetch:engine` |
| systemd/权限模型无关 | 无影响 | — |

### 2.8 同步后的 ABI 复检（不可跳过）

```bash
pnpm run verify:tos:abi -- --app-dir release/tos/x86_64/staging --platform x86_64
```

构建机通常是较新的发行版（本次为 glibc 2.44），**它无法暴露 glibc 上限问题**：
在 glibc 2.44 上跑通的二进制完全可能要求 GLIBC_2.36+，在 TOS 7 的 2.35 上直接
无法启动。唯一可靠的检查就是对照 TOS 7 上限做符号版本比对。

当前 better-sqlite3 预编译件距上限只剩 **1 个版本**，任何一次依赖升级都可能
把它推过临界线。该检查一旦报出 WARN，就必须人工判断是接受还是固定依赖版本。

---

## 3. 架构适配层自检清单

每次改动 `packaging/tos/` 或 `scripts/` 后：

```bash
pnpm run test:tos                       # 24 项规范与架构校验
bash -n packaging/tos/bin/motrix-tnas    # 启动 shim 语法
bash -n packaging/tos/DEBIAN/*           # 生命周期脚本语法
```

`test:tos` 已覆盖：元数据一致性、互斥字段、保留端口、图标规范、语言覆盖、
systemd 禁止项、生命周期脚本禁令、Debian 元数据、**ARM/x64 架构匹配**、
行尾归一化边界。

---

## 4. 平台真机验收

打包机自检无法替代真机。每次正式发布前，在**两种架构**的真实 TOS 设备上执行：

```bash
# 安装与启动
sudo dpkg -i motrix-tnas_x86_64.deb
systemctl status motrix-tnas
journalctl -u motrix-tnas -n 100

# 运行时 ABI 自证
node -p "process.report.getReport().header.glibcVersionRuntime"
ldd /usr/local/motrix-tnas/depends/server/bin/aria2c | grep -i "not found"

# 端到端
# 浏览器打开 http://<nas-ip>:16802/ ，用 operator-token 解锁，完成一次真实下载
```

卸载回归：

```bash
sudo dpkg --purge motrix-tnas
ls /usr/local/ | grep motrix     # 应无残留
ls /Volume1/motrix-tnas/        # 共享下载数据必须保留
```

---

## 5. 常见问题

| 现象 | 原因 | 处理 |
|---|---|---|
| `git rebase` 在 `package.json` 冲突 | 上游也改了 scripts 段 | 保留双方条目，手工合并 |
| `git diff upstream/main -- src/` 非空 | 有人改了上游代码 | 回退该改动；TOS 适配必须在外围层 |
| `stage:server` 报 "unsupported Server package target" | 目标组合不在 `supportedTargets` | 检查 `scripts/server-runtime-dependencies.json` |
| `verify:tos:abi` 报 GLIBC 超限 | 某个二进制要求比 2.35 更新的 glibc | 换用更早构建的依赖，或改用 musl 构建 |
| `.deb` 安装报 "package architecture (amd64) does not match" | 构建产物与 `DEBIAN/control` 不一致 | 重新构建；构建脚本会同时改写 `Architecture` 与 `config.ini` 的 `platform` |
| 包体过大 | Node 运行时 + Server 产物 | 确认只抽取了 `bin/node`，未整包解压 |
