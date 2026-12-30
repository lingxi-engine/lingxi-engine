# Mesh 502 / 心跳 `<html>` / 反复 `scp install.ps1` — 根因定案（2026-12-30 12:52 实测）

> 本文所有结论均来自本机进程表、SQLite、本地运行日志，以及 `lingxi-server` 上的 `ss`、`pm2 jlist`、nginx `error.log`、PM2 日志、`cron` 和文件 sha256 的只读实测。未修改任何服务器运行状态。

## 一、先纠正两个容易误判的现象

### 1. `scp site/install.ps1` 不会重启平台，也不是在往你电脑上装系统
`site/install.ps1` 是面向 Windows 最终用户的安装脚本（`irm .../install.ps1 | iex`），内容是 `msiexec`（装 Node）、`tar`/`robocopy`（解压引擎）、`Stop-Process`（停 3456 端口进程）。把它传到 `lingxi-server:/opt/lingxi-site/install.ps1`，**仅仅是更新官网提供给用户下载的静态脚本文件**。

实测证据：
- 服务器 `/opt/lingxi-site/install.ps1` 最后修改时间：`2026-12-30 08:23:59.137 +0800`
- 服务器文件 sha256：`e09cb4911c7b0aa45347acd6a7509c91144c1a2135a99cb992bae51e4948962d`
- 本地 `C:\Users\Administrator\lingxi-engine\site\install.ps1` sha256：`e09cb4911c7b0aa45347acd6a7509c91144c1a2135a99cb992bae51e4948962d`（完全一致）
- **推论：今早 08:23:59 之后（含 12:48–12:50 那一波密集工具调用），服务器上的 `install.ps1` 根本没有被重新覆盖写入过。** 日志里看到的相关 `scp` 字样，很多来自工具参数文本、一致性检查脚本或重复展示。

### 2. 日志「同一秒成对出现」有一半是双通道重复输出
用户贴出的日志每一行都长这样：

```
[Mesh] 连接到平台: wss://lingxi-engine.com/mesh-platform/mesh
[2026-12-29 21:19:26] [INFO] [console] [Mesh] 连接到平台: wss://lingxi-engine.com/mesh-platform/mesh
```

一条是裸 stdout，一条是 Logger 的 `[console]` 转发。两路都被界面显示时，**执行 1 次看起来就像执行了 2 次**。

## 二、Mesh `502` 和 `Unexpected token '<'` 的真正机制（铁证）

nginx `error.log` 里的原文（每次 502 都对应这条）：

```
connect() failed (111: Connection refused) while connecting to upstream
upstream: "http://127.0.0.1:3001/mesh" 或 "http://127.0.0.1:3001/api/instances/heartbeat"
```

含义非常直白：**平台进程 `lingxi-mesh`（`platform-server.ts`，监听 3001 端口）在那一刻没有监听 3001**。nginx 连不上后端，就返回 HTTP 502 错误页：
- WebSocket 握手收到 502 → `WebSocket 错误: Unexpected server response: 502` → 随后 `断开 (1006)`；
- 心跳 POST 收到 HTML 错误页 → `Unexpected token '<', "<html>..." is not valid JSON`；
- 1006 表示异常掉线（没收到正常关闭帧）。按客户端 5s→60s 指数退避重连，第 56 次重连说明当时已连续异常约 1 小时。

### 实测时间线（`lingxi-server` 证据）
| 时间（北京） | 事件 | 证据 |
|---|---|---|
| 12-29 晚间 ~21:19 | 平台 3001 长时间不健康，客户端已重连 56 次 | 用户日志 + 后续事故复盘记录「12-29 孤儿进程占端口事故」 |
| 12-30 08:07:24 – 08:14:36 | **连续 7 分多钟** `127.0.0.1:3001` Connection refused，心跳和 WS 全部 502 | nginx `error.log` |
| 12-30 08:23:59 | 官网 `install.ps1` 最后一次被同步更新（此后未再变） | 服务器文件 stat |
| 12-30 10:34:15 – 10:34:17 | `lingxi-engine`（3456）重启，2 秒 3456 refused（与 3001 无关） | PM2 `pm_uptime` + nginx `error.log` |
| **12-30 12:46:42 – 12:46:43** | **又一波 3001 Connection refused**：`/api/instances/heartbeat`、`/install.html`、`/health` 全部 502 | nginx `error.log` |
| **12-30 12:46:56** | `lingxi-mesh` 重新启动：`[Platform] v2 已启动, 端口 3001, SQLite 存储` | `/root/.pm2/logs/lingxi-mesh-out.log` |
| 12-30 12:47:09 | 实例重新上线 `[Mesh] 实例上线: lingxi-vm011ubu-ejv0` | 同上 |

### 为什么 3001 会反复起不来：`EADDRINUSE` 端口占用
`/root/.pm2/logs/lingxi-mesh-error.log` 中反复出现：

```
Error: listen EADDRINUSE: address already in use :::3001
    at Server.listen (node:net:2428:7)
    at <anonymous> (/opt/lingxi-hub/src/platform-server.ts:1195:10)
```

这就是经典的「**孤儿进程占住 3001 端口**」模式：
1. 某个操作把 PM2 里的进程停了或 `pm2 delete` 了，但旧的 `platform-server` 子进程没被彻底杀掉（变成孤儿进程），仍占着 3001；
2. 重新拉起的新进程启动到 `listen(3001)` 时撞上 `EADDRINUSE` 直接崩溃；
3. 在「旧孤儿被杀掉、新进程还没起来」或「进程被重启清理」的空窗期（例如 12:46:42→12:46:56 的 14 秒），3001 完全没人监听，nginx 就对外回 502 HTML；
4. PM2 `restart_time=0` 但启动时间变成 12:46:56，说明这次不是普通的 `pm2 restart`，而是**进程被删除/清理后重新 `start`**（或换了 PM2_HOME 重新拉起）。

### 服务器上已经有看门狗，且它本身不会主动搞挂服务
- 配置文件：`/etc/cron.d/lingxi-mesh-watchdog` → `*/2 * * * * root /opt/lingxi-hub/scripts/watchdog-mesh.sh`
- 逻辑：curl `http://127.0.0.1:3001/api/instances/list`，只要返回任意 HTTP 状态码（含 403，代表活着只是在鉴权）就静默退出；只有「端口无人监听」或「连续多次占用但不响应 HTTP」才动手拉起/重启，且只 kill 命令行带 `platform-server` 的进程。
- root crontab 里只有腾讯云 stargate 的官方 5 分钟保活，**没有其他自动执行 `install.ps1` 的 cron**。
- 结论：**看门狗是兜底救命的，不是事故源头。事故源头是有人在手动停/删/重启平台进程或启动冲突实例（例如并发 Agent 修 bug 时执行 pm2 操作、直接运行 platform-server 测试、或部署脚本附带重启服务）。**

## 三、为什么 `install.ps1` / 部署类命令会「经常出现」——多 Agent 并发 + 模糊目标死循环

1. **本机只有 1 个灵犀主进程**（PID 22192，`npm start` → `tsx index.ts`，今天 08:37:04 启动），不是开了几十个软件实例。
2. 但这一个进程内，「修复bug」群（`team-my9dh1up`）和自主任务里**同时跑着多个 Agent 任务**（日志中 11:40–11:51 有 4 个以上不同 agentId 在发言，12:48–12:50 两分钟内产生数百条交错的工具调用）。
3. 用户 12:44:35 发出的「搞好不要让我老是问」被设为任务名，而自主任务的系统规则写明「禁止停下来问用户、必须持续工作直到目标完全达成」。「搞好」+「不要问」没有可判定的停止条件。
4. 这些并发任务**共享同一个 `workspace`、同一个 git 仓库、同一个 `scripts/verify-site-consistency.ps1`**：
   - 多个 Agent 同时改校验脚本、互相覆盖补丁（实测 12:49–12:50 出现 `tmp2-patch-verify-tar.ps1`、`tmp3-patch-expand-tar.ps1` 反复写入，同一秒执行两次，一胜一负）；
   - 校验脚本用 `tar -O | Set-Content` 在 Windows PowerShell 下管道解码导致字节对比误判不一致 → 误以为「官网 tarball / install.ps1 没同步好」→ 触发重新打包、`scp`、跑部署；
   - 上下文频繁超过 60000 tokens 被压缩（2 分钟内压缩 4 次，单次最多压掉 100 条消息）→ Agent 忘记「已经同步过了」→ 重头来过。
5. 当部分 Agent 为了「修好 Mesh」去服务器重启/重拉 `lingxi-mesh` 时，**重启本身制造 10 秒左右的 3001 空窗 502**，恰好被其他正在跑健康探测的 Agent 撞上（例如 12:48:40 `probe-mesh-health.mjs` 失败退出码 3，12:49:38 又通过）→ 其他 Agent 判定「Mesh 还没修好」→ 再次介入重启/部署。**这就是「越修越坏、永远修不完」的自激振荡。**

## 四、当前状态（2026-12-30 12:51:53 实测）

- 服务器 `lingxi-mesh`：PM2 `online`，`restarts=0`（自 12:46:56 重拉后未再重启），PID 1227935 监听 `*:3001`。
- 本机直连 `http://127.0.0.1:3001/` → **HTTP 403**（后端活着，返回鉴权拦截，正常）。
- 公网 `https://lingxi-engine.com/mesh-platform/` → **HTTP 403**（nginx → 3001 链路已通，不再是 502）。
- 公网 `https://lingxi-engine.com/` → **HTTP 200**。
- 公网 `https://www.lingxi-engine.com/install.ps1` → **HTTP 200**，且与本地逐字节一致。

**结论：当前此刻链路是通的；但只要并发自主任务还在跑、还可能去重启平台进程或启动冲突实例，`EADDRINUSE` 与 502 就会复发。**

## 五、彻底防复发清单（按优先级执行）

1. **立即终止所有并发自主任务**（在「修复bug」群发送明确的停止指令，或在任务面板停止全部运行中的自主任务）。明确说出「停止、不要执行 scp/ssh/重启/pm2」，因为任务规则本身禁止 Agent 主动停下来提问。
2. **任何情况下，排障 Agent 禁止直接执行 `site/install.ps1`、禁止 `pm2 delete lingxi-mesh`、禁止绕过 PM2 手工 `node/tsx src/platform-server.ts` 占用 3001**：
   - `site/install.ps1` 只能作为静态文件在内容哈希不一致时 `scp` 覆盖（覆盖本身不影响服务运行）；
   - 重启 `lingxi-mesh` 只允许 `sudo pm2 restart lingxi-mesh`（先确认 `pm2 list` 里没有重复 app，且 3001 没有非 PM2 托管的孤儿 PID），一次操作后至少观察 60 秒。
3. **保留 `/etc/cron.d/lingxi-mesh-watchdog` 看门狗**（2 分钟巡检一次，逻辑安全），不要删；它是孤儿占端口或意外退出时的最后保险。
4. **如果要修代码防呆（建议在并发任务停干净后再做，改完跑 `tsc --noEmit` 与测试）**：
   - 平台启动时（`src/platform-server.ts` 监听 3001 处）优雅处理 `EADDRINUSE`：打印明确占用者 PID 并退出特定码，不要让 PM2 无间隔疯狂 crash-loop；
   - 一致性校验脚本 `scripts/verify-site-consistency.ps1` 解压 tarball 一律用 `tar -xzf ... -C <临时目录>` 落盘后用 `[IO.File]::ReadAllBytes` 比哈希，**禁止用 `tar -O` 管道接 PowerShell 字符串**（编码必损坏字节）；
   - 给「官网/GitHub/F盘备份/本地 四处一致」设单一执行锁（同一时刻只允许一个发布任务运行），发布任务模板内置「完成后必须停止，禁止顺手重启无关服务」；
   - 日志展示层对「原始 stdout」与「`[console]` Logger 转发」去重，避免一条日志显示两遍造成误判。
