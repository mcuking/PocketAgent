---
id: SPEC-0006
type: spec
title: 固定域名隧道、Docker 部署与端云节点
status: current
date: 2026-12-27
summary: Named/Quick 隧道与配置保存语义、Token 限制、容器入口与部署边界、Mac 出站节点协议及离线降级。
related: [ADR-0006, IDEA-0002, VER-0003]
---

# SPEC-0006：固定域名隧道、Docker 部署与端云节点

本文是 PocketAgent 当前**公网隧道、容器部署与端云执行节点**的行为契约与部署边界。它描述仓库中已经实现的配置校验、保存/回滚、隧道状态机、镜像与容器入口、Mac 出站节点协议与离线降级；源码、可运行测试与真实部署观测是可执行证据。**当前交付只完成源码、离线单测、静态配置检查与同进程真实回环 HTTP 自动化；没有在真实云主机、Docker daemon、真实 Cloudflare 隧道、真实浏览器或家用 Mac 的休眠/唤醒与真实 `osascript` 上做过端到端验收。** 下文命令与配置流程是部署指引，不代表本轮已经执行成功；未验收清单见 [IDEA-0002](../issues/ideas/IDEA-0002-real-environment-acceptance-p20-p21.md)，历史阶段结论见 [VER-0003](../issues/verifications/VER-0003-historical-phase-acceptance-and-gaps.md)，为何这样取舍见 [ADR-0006](../decisions/ADR-0006-cloud-node-proxies-local-capabilities-without-cloud-execution.md)。迁移前 `docs/P20-DEPLOYMENT.md`、`docs/IMPLEMENTATION.md` 附录 D/E 与 `docs/ROADMAP.md` P20/P21 已并入本文；本文以当前 `src/`、`Dockerfile`、`docker-compose.yml`、`docker-entrypoint.sh` 为准。模块地图见[架构蓝图](../architecture/overview.md)，HTTP 服务与工具权限的通用契约见 [SPEC-0005](SPEC-0005-clients-sync-and-tools.md)。

## 范围与目标用户结果

- **固定公网入口。** 用户用 Cloudflare Named Tunnel 把 `pocketagent serve` 映射到固定 HTTPS 域名，替代每次重启都会变的 Quick Tunnel 随机地址；未配置时保持原 Quick 行为。
- **容器常驻与持久化。** 提供 Linux amd64/arm64 云主机可用的 `Dockerfile`、`docker-compose.yml` 与入口脚本：非 root 运行、只发布宿主回环端口、专用状态卷持久化会话/数据库/配置/密钥、健康检查只探 Node 存活。
- **云端大脑 + 本机执行节点。** 云主机上的 `serve` 只保留 `macos_calendar`、`macos_reminders`、`mac_vault_search`、`mac_vault_read` 四个**代理**工具；真实执行只在用户家中 Mac 的 `pocketagent node --connect` 进程中，经出站 SSE 接收调用并在本地权限与知识库沙箱内执行。
- **非目标。** 不提供云主机编排/反向代理/多租户/高可用集群；不把 Mac 知识库或日历数据同步到云端；不代理任意 shell 或文件系统；不保证桌面 Docker、合盖 Mac 或手机常驻；不保证离线排队、跨重启恰好一次投递或第三方（Cloudflare/网络/磁盘）正确性。

## 可观察行为契约

### 1. 凭据、启动开关与安全基线

| 名称 | 作用 | 存储与读取时机 |
| --- | --- | --- |
| `POCKETAGENT_TOKEN` | PocketAgent 校验 Web/API 访问的 API Bearer 口令；启动日志登录链接与节点通道都用它 | 启动环境或状态目录 `.env`；只在 `serve` 启动时读取，修改后需重启服务；`/health` 与静态外壳免鉴权；公网可达时**必须**设置随机口令 |
| `CLOUDFLARE_TUNNEL_TOKEN` | `cloudflared` 连接 Named Tunnel 的 Token；它本身不校验 PocketAgent 的 HTTP 请求 | 状态目录 `.env`（设置页保存或手工写入）；隧道管理器直接读原始行，不经 Node 注入的 `process.env` 副本 |
| `publicDomain` | 固定公网 origin（如 `https://pa.example.com`） | 状态目录 `config.json`；由设置页/接口写入 |
| `POCKETAGENT_TUNNEL=1` / `--tunnel` | 自动拉起公网隧道 | `serve` 启动参数/环境；Named 配置完整时无论是否带该开关都会尝试 Named 启动；未配 Named 时它触发 Quick |
| `--deny-ask` | `serve` 的 `ask` 工具审批一律拒绝 | 启动参数；不属于隧道凭据 |

- 访问口令建议用 `openssl rand -hex 32` 生成十六进制/URL-safe 值；不要使用含 `#`、整值首尾成对引号或异常空白的值（见第 6 节字符限制）。不要把任何真实 Token、`.env` 或加密钥的截图写进 Git、文档或工单；`.dockerignore` 排除根 `.env`、`*.log` 与 `pocketagent-data`，但 Compose 自身仍会读取项目根 `.env` 做变量替换，因此不要把生产秘密放进 Compose 的 `environment:`/构建参数。
- **状态与日志敏感面。** `tunnel` 状态只暴露 `mode`、`publicDomain`、`tokenConfigured`、`tokenMasked` 等安全元数据，不回显 Cloudflare Token 明文；`tunnel.json` 只存 Token 的 SHA-256 摘要（`tokenDigest`）而不存明文，成功写盘时以 `0600` 模式创建（已存在文件不会被重新收紧权限，依赖状态目录权限）；`tunnel.log` 是 `cloudflared` 的原始 stderr，`serve` 启动行含 `/?token=<访问口令>` 登录链接，二者都需按敏感日志保护。Named 模式下 Cloudflare Token 会出现在 `cloudflared` 进程 argv（`run --token <TOKEN>`），同机可读进程参数的用户或监控可见；Cloudflare Token 与 API 访问口令的字符往返限制见第 6 节。

### 2. 固定域名配置接口与双文件保存

除 `/health` 与静态资源外，配置接口沿用访问口令鉴权；`GET /connection` 返回连接信息（`bindHost`、`port`、`lanListening`、`lanUrls`、当前 API 访问口令字段 `token` 供已鉴权客户端复用、`tunnel` 安全状态），其中 `tunnel.tokenMasked` 短 Token（≤10 字符）全遮蔽为 `••••••••`，更长 Token 仅露首尾各 4 位。

`POST /connection/tunnel/config` 是固定域名与 Cloudflare Token 的在线保存入口：

- 实例未接入 `QuickTunnelManager` 时 400 `当前实例未接入 QuickTunnelManager`。
- 请求体先由通用 `readBody` 读取（全局上限 10,000,000 字节；超过该上限时 `readBody` 拒绝并被本路由的解析 `catch` 映射为 400），再按字符串长度 `> 65_536` 返回 **413** `固定隧道配置请求体过大`（对 ASCII 约 64 KiB；按解码后的字符数计，不是严格字节数）。非法 JSON → 400 `请求体不是有效 JSON`；非对象（数组/`null`/标量）→ 400 `请求体必须是 JSON 对象`。
- 只允许 `publicDomain` 与 `token` 两个字段；出现未知字段 → 400 `固定隧道配置包含不支持的字段`。`publicDomain` 必填，可为字符串或 `null`；缺失 → 400 `缺少 publicDomain（传 null 可关闭固定域名）`；类型错误 → 400 `publicDomain 必须是字符串或 null`。`token` 可省略；存在时必须是字符串或 `null`，否则 400 `token 必须是字符串或 null`。
- `publicDomain` 经 `normalizePublicDomain` 归一：空串/`null`/纯空白关闭固定域名；非空时只接受 HTTPS origin（拒绝 `http`、userinfo、路径、查询串、`#fragment`、localhost、IP 字面量、单标签主机名、首尾点，长度 ≤2048），返回规范化 origin；失败为 400 固定文案，不回显用户输入。两处边界以源码为准：主机名只做“含点且非 IP/localhost”的启发式检查，不解析 DNS/不排除内网域名；**显式非默认端口当前不会被单独拒绝**（如 `https://pa.example.com:8443` 会原样保留在 origin 中），迁移前 `docs/P20-DEPLOYMENT.md` 所写“无端口”已过时。
- `token` 经 `normalizeTunnelToken` 归一：省略表示**保留**原 Token；`null`/空串/纯空白表示**清除**；非空字符串 trim 后要求长度 ≤4096 且全部为可见 ASCII `\x21-\x7e`（不含空白/控制字符；`#` 与成对引号在归一化层被接受，但其存储往返限制见第 4 节）；失败为 400 `Cloudflare 隧道令牌格式无效…`，不回显原值。
- 域名与 Token 同时具备才进入 Named 模式（`desiredConfig`：`mode:"named"`、`publicUrl` 为固定 origin、带 Token 摘要）；只配其一或都未配时运行时回落 Quick 目标，但仍会保存已填写的配置。
- 保存成功且热应用调用完成 → 200 `{ ok: true, changed, restarted, publicUrl, saved: true, tunnel }`：`changed` 表示配置层域名或 Token 是否变化；`restarted` 表示是否真的停止了旧隧道并按新目标重建。运行时有效目标（模式/域名/Token）未变时即使配置字段变化也可能 `changed: true, restarted: false`（例如未配域名时改 Token）；相同配置且未运行时可能 `changed: false, restarted: false`；运行中且有效目标变化时先停旧再按新配置启动，`restarted: true`。
- 保存成功但热应用失败 → **502** `{ ok: false, changed: true, restarted: false, saved: true, error: <安全状态错误或固定兜底>, tunnel }`。**配置已经落盘**，重启服务/容器会重新读取；调用方不应把 502 当成未保存而反复输入密钥。热应用失败不会反向回滚已保存配置。
- 写盘失败 → 500 固定文案：域名写入失败 `保存固定域名配置失败，请检查状态目录写入权限`；Token 写入失败 `保存 Cloudflare 隧道令牌失败，请检查状态目录写入权限`；Token 失败且回滚旧 `config.json` 也失败 `保存 Cloudflare 隧道令牌失败，且固定域名配置回滚失败，请检查状态目录后重试`。响应不回显 Token、路径或底层异常。失败阶段由 `TunnelConfigSaveError.stage`（`domain`/`token`/`rollback`）区分。
- **双文件不是跨文件事务。** `saveTunnelConfigToDisk()` 先在内存快照旧 `config.json` 的原始字节与 `0777` 内权限位，写入新域名（`savePublicDomainToDisk()`：保留其他用户字段/未知字段；临时文件写入后 chmod 0600 再 rename）；只有在提供 Token 时才更新 `.env`（`upsertEnvSecret()`：去掉 `\r\n` 并 trim、按原始 `KEY=value` 行写入、替换同名键、新键追加到末尾、保留其他非空行原顺序、丢弃纯空行、临时文件 0600 后 rename，并 chmod 目标 0600）。若 `.env` 写入抛错，尝试用 `config.json.rollback.tmp` 原子恢复旧字节与权限（原先不存在则删除新建的 `config.json`），然后报 Token 失败；恢复本身失败报 `rollback` 阶段。边界：进程恰在两次 rename 之间被强杀、或磁盘/权限同时阻止回滚时，两个文件可能不一致，需人工检查 `config.json.rollback.tmp`；`.env` 更新自身不参与同一事务，可能在配置回滚后仍留下已写入的新 Token；临时文件固定命名不是多进程并发锁；不保留 setuid 等特殊位，不解决符号链接竞态；非 POSIX 文件系统可能忽略 chmod；更新 `.env` 会保留其他非空行原顺序、丢弃纯空行。操作期间不要并发修改状态目录，重要变更前先停止写入并备份。
- `POST /connection/tunnel` 是旧启停入口：`{ "enabled": false }` 调 `tunnel.stop()` 并返回 200 与状态；其他值调 `tunnel.start(实际端口)`，成功 200 `{ ok, publicUrl, tunnel }`，失败 500 只返回 `status.error` 或固定兜底，不透传底层异常。该入口不保存配置。

### 3. 隧道运行、就绪判定与自愈

- **模式与参数（[`src/tunnel.ts`](../../src/tunnel.ts) 的 `QuickTunnelManager`）。** 未配置固定域名且无固定 Token 时维持 Quick：`cloudflared tunnel --no-autoupdate --metrics 127.0.0.1:0 --url http://127.0.0.1:<port>`；Named 模式参数为 `cloudflared tunnel --no-autoupdate --metrics 127.0.0.1:0 run --token <TOKEN>`。子进程以 detached 方式启动、`unref()`，stderr/stdout 写入状态目录 `tunnel.log`；二进制由 `CLOUDFLARED_BIN`、`~/.pocketagent/bin/cloudflared`、`/opt/homebrew/bin/cloudflared`、`/usr/local/bin/cloudflared` 等候选查找并检查可执行位（测试可注入替身）。
- **就绪。** Quick：日志出现 `https://<随机>.trycloudflare.com` 且（日志出现 `Registered tunnel connection` 或启动已超过 5s）即完成；Named：必须从日志解析到 `Starting metrics server on 127.0.0.1:<port>/metrics` 对应的本地 `/ready` 端点，并由 `probeReadyTarget()` 在该端点 `fetch`（2.5s 超时）拿到 `readyConnections >= 1`，同时子进程仍存活、启动轮次未被取消/配置未变化，才算 ready；固定 `publicUrl` 取配置的 `publicDomain`，**不信任 stderr 中出现的随机 `trycloudflare` 地址**。启动轮询间隔默认 250ms，启动超时默认 **22,000ms**（Named 超时文案 `建立固定域名隧道超时`，Quick 为 `建立公网穿透隧道超时`）；子进程 error/退出/超时或取消会清理子进程并拒绝启动。
- **持久化与恢复。** 成功启动后把 `{ pid, port, publicUrl, readyUrl?, mode, tokenDigest? }` 写入状态目录 `tunnel.json`（`0600`，Named 只存摘要）。下次 `start()` 的候选恢复与 `getUrl()` 可在同端口、同模式/域名/Token 摘要、进程仍存活且未出现僵死日志时复用既有进程；`start()` 还会经 `verifyConnectorReady()` 确认 `/ready` 健康，不健康则杀掉旧进程并重建；不兼容则先杀旧进程并清理状态文件。`tunnel.json` 落盘失败不影响当前进程内隧道，但重启后不能复用。Linux 上额外通过 `/proc/<pid>/cmdline` 验证 PID 仍是 `cloudflared tunnel` 进程以降低 PID 复用误杀；非 Linux 或注入 PID 场景只做存活检查。
- **自愈与僵死识别。** 就绪后启动 30s 周期的 watchdog（`unref`）：每次 `verifyConnectorReady()` 检查日志尾部是否出现 `Tunnel not found`/`Unauthorized: Tunnel` 类僵死错误（有则立即判不健康；无 `/ready` 地址时退化为 PID 存活）；连续 **2 次**探针失败或出现僵死日志时杀掉当前进程并按当前配置重新启动。自愈只修复短期进程/网络错误，不保证修复 Cloudflare 账户、DNS 或 ingress 配置错误，也不保证恢复一定成功。
- **配置切换。** `applyNamedSettings()` 计算新配置与当前有效目标；无运行时变化只更新内存配置并返回 `restarted: false`；有变化则递增取消 epoch、停止旧进程（停止会杀掉当前进程、清 `tunnel.json`、关闭 watchdog）、等待进行中的 `starting` 轮次落定，再以新配置启动；若原先正在运行/启动且有端口则重建并返回 `restarted: true`，否则只落内存配置等待后续启动。启动过程中再次轮换配置会取消旧轮次并用新目标重建。`stop()` 递增 epoch、清端口与失败计数、停 watchdog、杀进程并移除状态文件；不保证已脱离的子进程在极端情况下一定立即退出。
- **命名注意。** `QuickTunnelManager` 同时管理 Quick 与 Named；`getStatus().available` 仅表示找到可执行文件，`running` 表示当前有存活且兼容的隧道 URL；`mode` 是**期望模式**（域名与 Token 均具备时为 `named`，否则 `quick`），不等于当前一定运行。`/health` 不检查隧道；`GET /connection` 的 `tunnel` 状态才反映隧道管理器视图。

### 4. Docker 镜像、Compose 与入口脚本

**多阶段镜像 [`Dockerfile`](../../Dockerfile)：**
- `cloudflared` 阶段：`node:22-bookworm-slim` 基础，安装 `ca-certificates` 与 `curl`；按 `TARGETARCH`（仅 `amd64`/`arm64`）从 GitHub Releases 下载 `cloudflared-linux-<arch>`，`CLOUDFLARED_VERSION=latest` 时走 `latest/download`，否则 `download/<version>`；下载后 `chmod 0755` 并执行 `--version`。**没有 checksum 或签名校验**；默认 `latest` 不可复现，生产应固定 `CLOUDFLARED_VERSION` 并在构建管线加哈希校验/镜像扫描。
- `build` 阶段：全局安装 pnpm 12.26.0，按根 `package.json`/`pnpm-lock.yaml` `pnpm install --frozen-lockfile`，复制 `tsconfig.json` 与 `src`，执行 `pnpm run build:core`（`tsc`）与 `./node_modules/.bin/tsc --noEmit -p tsconfig.json`。
- `prod-deps` 阶段：按同一 lock 执行 `pnpm install --frozen-lockfile --prod --ignore-scripts`，最终镜像只带生产依赖。
- `web-build` 阶段：在 `apps/web` 按 `package.json`/`package-lock.json` 执行 `npm ci`，复制 `index.html`、`tsconfig.json`、`vite.config.ts` 与 `src` 后 `npm run build` 产出 `apps/web/dist`。
- `runtime` 阶段：`node:22-bookworm-slim`；安装 `ca-certificates` 与 `gosu`；创建 UID/GID 10001 的 `pocketagent` 系统用户与 `/data/.pocketagent`（0700）；复制 cloudflared、生产 `node_modules`、`dist`、`apps/web/dist`、`package.json`、入口脚本；`chmod 0755` 入口并断言 `dist/cli.js`、`dist/serve.js`、`apps/web/dist/index.html` 存在。默认 `ENV NODE_ENV=production`、`POCKETAGENT_HOME=/data/.pocketagent`、`POCKETAGENT_HOST=0.0.0.0`、`POCKETAGENT_PORT=4318`，`EXPOSE 4318`，`HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3` 用容器内 Node `fetch('http://127.0.0.1:4318/health')`；`ENTRYPOINT` 为入口脚本，`CMD ["node", "dist/cli.js", "serve"]`。
- 构建假设仓库脚本、lock 文件、Web 产物路径与网络可用（Node/npm registry、Debian apt、GitHub Releases 或代理）；当前 Linux 上的 frozen lock / npm registry / 构建脚本兼容性未验证，需要联网安装依赖。

**容器入口 [`docker-entrypoint.sh`](../../docker-entrypoint.sh)：** `set -eu`；`STATE_DIR=${POCKETAGENT_HOME:-/data/.pocketagent}`，修剪冗余尾斜杠后拒绝 `/`（exit 64 `POCKETAGENT_HOME must not be the filesystem root`）与非绝对路径（exit 64 `must be an absolute path`）；不做 `..` 完全规范化，也不解析符号链接。仅当主命令第一个参数是 `node` 时把它改写为 `node --disable-warning=ExperimentalWarning --env-file-if-exists="$STATE_DIR/.env" "$@"`（其他排障命令不会加载 `.env`）。若以 root（`id -u` 为 0）启动：`mkdir -p "$STATE_DIR"`、**递归** `chown -R pocketagent:pocketagent "$STATE_DIR"`，然后 `exec gosu pocketagent "$@"` 降权；非 root 启动不 chown、直接 `exec "$@"`。因此 `POCKETAGENT_HOME` 只能指向专用卷/空目录，绝不能指向 `/`、系统目录、家目录或混用目录；既有文件属主会被改变。

**Compose 配置 [`docker-compose.yml`](../../docker-compose.yml)：** 项目名 `pocketagent`，服务 `pocketagent`，镜像 `pocketagent:local`，`build.args.CLOUDFLARED_VERSION` 默认 `latest`，`restart: unless-stopped`，`init: true`（tini 作 PID 1 转发信号并回收子进程），`stop_grace_period: 30s`；环境固定 `NODE_ENV=production`、`POCKETAGENT_HOME=/data/.pocketagent`、`POCKETAGENT_HOST=0.0.0.0`、`POCKETAGENT_PORT=4318`；只挂载 `./pocketagent-data:/data/.pocketagent`；只发布宿主 `127.0.0.1:${POCKETAGENT_HTTP_PORT:-4318}:4318`（不要改成 `0.0.0.0:4318`，公网入口应只有 Cloudflare 固定域名）；健康检查与 Dockerfile 同款 Node fetch。

**部署步骤（指引，非本轮执行）。** 在仓库根目录：
```bash
install -d -m 700 pocketagent-data
umask 077
printf 'POCKETAGENT_TOKEN=%s\n' '<随机生成的访问口令>' > pocketagent-data/.env
chmod 600 pocketagent-data/.env
docker compose up -d --build
docker compose ps
docker compose logs --tail=80 pocketagent
```
- Cloudflare 侧：在 Zero Trust 创建 Named Tunnel，配置 Public Hostname 指向同容器内的 `http://127.0.0.1:4318` 并完成 DNS 路由；不要将 Token 或真实控制台截图写入仓库/工单。云主机本机浏览器打开 `http://127.0.0.1:4318`（或 SSH 端口转发）登录，进入设置页 **⚡ 模型与连接 → 固定域名隧道（Named Tunnel）**，填写固定 origin 与 Token，点 **保存并应用**。已有 Token 时留空保存表示保留；**清除 Token** 会发送 `token: null`，保留域名并尝试停止 Named/回退 Quick；域名留空保存会删除固定域名设置。重启后若 Named 域名与 Token 均配置，`serve` 会自动尝试拉起固定隧道。
- **备份、升级与清理。** 升级前 `docker compose stop` 并复制整个 `pocketagent-data`（含隐藏文件 `.env`、`config.json`、`memory.db`、`todos.db`、会话/工作区与 `tunnel.json`）；备份含明文 Token 与模型 Key，按密钥保管。不能只备份 `config.json` 而漏 `.env`（Named Token 在 `.env`），也不能只备份 `.env` 而漏域名/配置。恢复时保持文件属主/权限，root 启动时入口会重新 chown。`docker compose up -d --build` 重建镜像并复用卷；`docker compose down` 默认保留卷，**不要随意 `docker compose down -v` 或删除 `pocketagent-data`**。迁移到新云主机需同时迁移卷内容与访问口令。
- **已知限制（未验证或设计边界）。** 上述文件历史上只做过静态校验（入口 `sh -n`、隔离的 `docker compose config`）；**镜像构建、下载、容器启动、卷迁移、健康检查、SIGTERM 停止、断电重启与真实固定域名均未运行验证**。`restart: unless-stopped`、`init: true`、30s grace 依赖 Docker 守护进程持续运行；桌面 Docker/OrbStack 休眠或退出不会常驻；宿主断电/磁盘满/OOM/健康检查连续失败、Cloudflare 侧故障需外部监控与备份（Docker healthcheck 只记录健康状态，不执行重启策略）。`/health` 只证明 Node HTTP 能返回，不代表 cloudflared 已连接、Named 路由正确、模型可用或节点在线。专用卷权限/属主、SELinux、AppArmor、root squash、只读卷、NFS/网络文件系统、符号链接、Windows/macOS 宿主 bind、非 root `user:`、gosu 与 tini 信号链均未在真实 Docker 验证。Node `ensureStateDir` 与 UI 保存的 `.env`/`config.json` 目标为 `0600`，但不改变既有父目录权限；数据库/日志与工作区保护取决于系统用户/卷权限，无额外卷加密。

### 5. 端云执行节点（[`src/node-bridge.ts`](../../src/node-bridge.ts)）

**角色与注册。** 云端 [`src/serve.ts`](../../src/serve.ts) 创建 `NodeBridgeHub`，通过 [`src/tools.ts`](../../src/tools.ts) 的 `registerRemoteNodeTools()` 只向 `ToolRegistry` 注入四个代理：`macos_calendar`、`macos_reminders`、`mac_vault_search`、`mac_vault_read`；`createRemoteNodeTools()` 的 `run()` 仅调用 `hub.invoke()`，捕获 `NodeOfflineError` 后返回固定离线文案，其他错误向上抛；云端原生工具实现不被注册，不会调用 `osascript` 或读云端文件冒充本机结果。Mac 侧 `getNodeLocalTools("darwin")` 才有真实 `macos_*`、`mac_vault_*` 实现；`pocketagent node --connect` 加载真实配置、权限、`VaultManager` 与工具后常驻。`ServerOptions.nodeBridge` 可注入测试实例，默认由 `startServer` 创建；服务关闭时一定调用其 `close()`。

**鉴权与路由（[`src/server.ts`](../../src/server.ts)）。** 节点路由复用服务的 `POCKETAGENT_TOKEN`，但只接受完全匹配的 `Authorization: Bearer <token>` 请求头，**不接受 `?token=` 查询串**；未配置口令时节点通道整体禁用并返回 503 `NODE_AUTH_NOT_CONFIGURED`，口令缺失/错误返回 401 `NODE_UNAUTHORIZED`。口令不进入节点连接 URL；`redactNodeSecret()` 会把错误/状态文本中的口令替换为 `[REDACTED]`，状态错误不回显口令或底层异常。

| 节点路由 | 行为与状态码 |
| --- | --- |
| `POST /nodes/register` | 解析 JSON（非法 → 400 `INVALID_NODE_REQUEST`）并 `hub.register()`；成功 **201** 返回 `{ nodeId, heartbeatIntervalMs }`（默认心跳间隔 15,000ms），不返回 Token |
| `GET /nodes/stream?nodeId=` | 缺 `nodeId` → 400；未知节点或 hub 已关闭 → 404 `NODE_NOT_FOUND`；成功升级为 SSE 下行流，先发 `retry: 1000`、`event: ready`、`data: {"nodeId":…}`，每 15s 发 `: ping` 注释心跳，未知路径/方法按路由兜底 |
| `POST /nodes/result` | 解析 JSON（非法 → 400 `INVALID_NODE_REQUEST`）并 `hub.handleResult()`；成功 200 `{ ok: true, callId }` |
| `GET /nodes` | 返回 `{ nodes: NodeInfo[] }`：`nodeId`、`name`、`platform`、`online`、`tools`（名称/说明/参数 schema）、`registeredAt`、可选 `connectedAt`/`lastSeenAt`；不含任何凭据 |
| 其他 `/nodes*` | 404 `{ error: "未知节点路径", code: "NODE_ROUTE_NOT_FOUND" }`；未捕获异常统一 500 `NODE_INTERNAL_ERROR` 固定文案 |

**注册校验与连接生命周期。** `register()` 要求 JSON 对象；`tools` 必须为非空数组且不超过 64 项、名称只能在上述四个白名单内、不得重复、`parameters` 若给出必须是对象，否则 400 `INVALID_NODE_TOOLS`/`NODE_TOOL_NOT_ALLOWED`；`name` 截断 80 字符（默认 `Mac 本地节点`），`platform` 截断 40 字符（默认 `unknown`）。可选 `nodeId` 必须匹配 `^[A-Za-z0-9_-]{8,96}$`（否则 400 `INVALID_NODE_ID`）；重连时该 `nodeId` 必须已存在（否则 404 `NODE_NOT_FOUND`，连接器会清掉旧 ID 重新注册）；复用节点会先 `resetConnection()`：停心跳、结束旧 SSE、把该节点所有挂起调用以 `NodeOfflineError` 拒绝，再更新名称/平台/工具。新节点注册时若达到 `maxNodes=128`，优先淘汰离线节点记录，仍无空间则 503 `NODE_CAPACITY`。`attachStream()` 时若节点已有流，先下线旧连接并拒绝其挂起调用；流对象已关闭时 409 `NODE_STREAM_CLOSED`；写 ready 失败时同样 409 并清理在线状态。`detachStream()`（流 close/error 或写心跳失败）立即把节点标 offline 并拒绝其全部挂起调用。`close()` 幂等：停心跳、结束流、拒绝所有挂起调用为离线错误、清空节点。

**调用与离线降级。** `invoke(tool, args, { nodeId?, timeoutMs? })`：`tool` 非空字符串、`args` 必须是对象；若指定 `nodeId`，只会在该节点在线、有流并声明了该工具时选中它，不匹配即按离线失败；未指定 `nodeId` 时选择已连接时间最新（`connectedAt` 最大）的在线且具备该工具的节点。**没有合适节点时立即返回拒绝的 `NodeOfflineError`（HTTP 语义 503、code `NODE_OFFLINE`，默认消息 `Mac 本地节点当前离线/合盖，请开盖后再读取本机文件`），不创建定时器、不排队、不回退云端执行**；代理工具的 `run()` 把它转成上述固定文本返回模型。挂起调用达到 `maxPendingCalls=256` 时返回 429 `NODE_BUSY`；单次调用默认超时 `callTimeoutMs=60_000`，超时返回 504 `NODE_TIMEOUT`，文案 `Mac 本地节点响应超时（<ms>ms），请稍后重试`，调用中途节点断线则由 `detachStream` 立即以离线错误结束而不是等超时。调用帧经节点 SSE 下发为 `event: call`、`data: {"callId","tool","args"}`，`callId` 为随机 UUID。

**结果上行。** `POST /nodes/result` 的 `handleResult()` 要求对象、非空 `callId`、布尔 `ok`、可选字符串 `nodeId`；成功结果若带 `result` 必须是字符串，`error` 被截断到 2,000 字符、默认 `本地节点未返回错误信息`。未知/已返回/已超时的 `callId` → 404 `NODE_CALL_NOT_FOUND`；`nodeId` 与挂起调用归属不一致 → 403 `NODE_CALL_MISMATCH`；形状不合法 → 400 `INVALID_NODE_RESULT`。形状校验在消费 pending 之前完成，非法回包不会丢掉仍在等待的调用；成功回包以字符串兑现，失败回包以 `NodeRemoteToolError`（502 `NODE_TOOL_FAILED`，`本地节点执行失败：…`）拒绝。迟到结果在超时后到达会被 404 拒绝并忽略。

**Mac 连接器（`NodeConnector`）与 CLI。**
- 启动：`pocketagent node --connect <url> [口令来源] [--name <设备名>] [--node-id <id>]` 由 [`src/cli.ts`](../../src/cli.ts) 懒加载 `runNodeCommand()`；当前仅 `process.platform === "darwin"` 可运行（其他平台固定报错）；无本地工具时报错。`runNodeCommand()` 读取真实配置、构建 `VaultManager`、`PermissionManager`（TTY 下用 `readline` 逐次询问 `y` 允许本次 / `a` 本会话总是允许 / 其他拒绝；非 TTY 直接 deny；并发提问串行排队）、`ToolRegistry` 与 `toolContext`，以 `POCKETAGENT_HOME` 下的配置为准。SIGINT/SIGTERM 调 `connector.stop()` 并关闭 readline；错误只输出脱敏短文本，不打印堆栈或请求头。
- 连接地址由 `normalizeNodeConnectUrl()` 归一：只允许 `https:` 或 `http:`；`http:` 仅允许回环主机 `localhost`、`127.0.0.1`、`[::1]`/`::1`；拒绝其他协议、URL 内嵌用户名/口令、查询串与 `#fragment`；修剪路径尾斜杠、保留反向代理路径前缀。缺少口令给出固定错误；`--token`、`--token-file`、`POCKETAGENT_TOKEN` 的读取顺序为：出现 `--token`/`--token-file` 时**argv 中最后给出的那个来源生效**，两者都未给时回退 `POCKETAGENT_TOKEN`；`--token-file` 读取失败报固定文案，文件内容剥离 UTF-8 BOM 与首尾空白/换行；`--token` 的值也 trim。**`--token` 会出现在本机进程 argv**（同机用户/监控可能读到），帮助文案建议生产用环境变量或 `--token-file`；当前实现**不强制检查 `--token-file` 文件权限**。`--node-id` 匹配 `^[A-Za-z0-9_-]{8,96}$`，`--name` trim 后 ≤80 字符；未知参数只回报 flag 名或“位置参数”，不回显原始值；`--help` 优先于缺少连接参数。
- 会话循环：`run()` 重复调用复用同一 Promise。每次尝试先 `POST /nodes/register`（带 `nodeId` 若已知）→ `GET /nodes/stream?nodeId=…` 并带 `accept: text/event-stream`、`cache-control: no-cache` 与 Bearer 头 → 消费 SSE。`event: call` 帧交给 `receiveCall()`；`ready`、注释心跳与其他事件被忽略；畸形 JSON 调用帧只上报错误并忽略；流尾无空行的最后一块也按完整帧处理。注册 400/401/403 与下行流 400/401/403 视为不可恢复 `fatal`；注册 404（且带旧 `nodeId`）清掉旧 ID 后作为可恢复错误重连；下行流 404 也清掉旧 ID 后重连；其他网络/HTTP 错误可重试。`connectUrl` 不支持明文远端 HTTP，避免口令明文传输。
- 重连退避：`computeReconnectDelay(attempt)` 以 `initialDelayMs=500`、`multiplier=2`、`maxDelayMs=30_000` 计算 `min(max, initial × multiplier^(attempt-1))`，再在 `[base×(1-jitter), base×(1+jitter)]`（`jitterRatio=0.2`，即约 ±20%）内按 `Math.random` 抖动并**夹到不超过 30,000ms**；`attempt` 从 1 开始递增；中止信号可立即打断等待。**只有下行流稳定在线至少 5,000ms（`DEFAULT_NODE_STABLE_SESSION_MS`）后断开才清零失败计数**；刚建连就断开仍递增退避，不会每 500ms 无限重试。`stop()` 中止当前请求/等待，状态置 `stopped`（`fatal` 状态保留）。
- 本地执行与幂等：`receiveCall()` 先查已完成结果缓存（`maxRememberedCalls=1024`，FIFO 淘汰最旧）；命中则**只重传缓存结果，不再次执行本地工具**；相同 `callId` 仍在途则忽略重复帧。`args` 非对象时直接回失败结果“工具参数必须是 JSON 对象”。执行前 `permissions.check({ tool, summary, args })`，只有返回对象且 `decision === "allow"` 才执行；权限层返回 `always`、异常、`undefined` 或畸形对象一律按拒绝处理并回安全原因；`summarize` 失败不影响执行。未知工具、非字符串返回值、执行抛错都转为失败结果。成功结果与错误文本都经 `redactNodeSecret()` 脱敏并截断（结果上限 64,000 字符）；`postResult()` 失败只通过 `onError` 报告，不重试、不持久化；上行返回 404/409 被视为调用已失效/冲突而忽略，其他非 2xx 上报 `云端未接受节点结果（HTTP <status>）`。
- **不保证恰好一次。** 结果缓存只在 Mac 进程内存中；跨进程重启、缓存淘汰后、或 Mac 在调用执行后被强杀时，同一 `callId` 可能重新执行或结果丢失。服务端重连时会让旧会话挂起调用立即失败；Mac 端收到的本地副作用是否已发生无法自动对账。原生写入仍受本地工具与权限实现约束；当前唯一 `macos_*` 写入实现是真实 `osascript`，测试中用注入替身。
- **关闭顺序。** `serve` 的 `server.close()` 先 `nodes.close()` 结束节点 SSE 并拒绝挂起调用，再结束客户端 SSE、停止接收新连接并回收空闲 keep-alive；250ms 内仍有不配合的套接字则 `server.closeAllConnections()` 强制回收，不保证优雅排空全部在途业务。`NodeConnector` 的 `stop()` 中止 fetch 与流；挂起请求可能被对端关闭，但状态与错误已脱敏。

### 6. Token 字符集与 Node 环境文件的已知限制

- `normalizeTunnelToken` 接受 trim 后的可见 ASCII（含 `#`、成对引号），但**存储/重启往返并非对每个字符都安全**。
- `upsertEnvSecret()` 以原始 `KEY=value` 行写入 `.env`；Node 的 `--env-file-if-exists` 加载时，环境文件解析会剥离整值外层成对引号，并把未转义 `#` 后的内容当作注释/截断。因此经 Node 加载的 `POCKETAGENT_TOKEN`、模型 Key 等若含 `#` 或整值首尾引号，可能被截断/改变。**不要用这些字符构造口令或模型 Key**；访问口令请使用十六进制/base64url 等安全字母表。
- Cloudflare Token 由隧道管理器直接读状态目录 `.env` 原始行（支持注释、CRLF、`export ` 前缀；同名键最后一行生效；去一层成对引号），不依赖 Node 注入的 `process.env` 副本。这可保留多数 `#` 等内容，但整值首尾引号在“首次保存的输入值”与“重启后读回值”之间会被剥掉一层，可能造成会话内可用而重启后 Token 不一致/不 ready；含这些字符的任意 Token 没有经过真实隧道验收。优先使用 Cloudflare 控制台给出的原始 Token（通常是受限字符集），不要额外包引号或手动改字符。
- 服务端/子进程的日志与状态不输出 raw Token；但 `cloudflared` argv 可见、`tunnel.log` 为原始 stderr、启动日志中的 Web 登录链接包含访问口令。shell 历史、环境转储、进程参数与备份仍可能泄露凭据，请按生产密钥管理。
- `.env` 是状态目录的敏感文件（`0600`），不是仓库文件；`.dockerignore` 排除它，备份时也要按凭据保护。

## 失败、并发与恢复语义

- **配置保存不是事务。** 域名与 Token 分属 `config.json` 与 `.env`；进程在两次 rename 之间被强杀、磁盘/权限阻止回滚、`.env` 更新自身失败而 `config.json` 已恢复等情况下，状态可能不一致；`config.json.rollback.tmp` 固定命名、无并发锁。保存成功但热应用失败（502）不回滚落盘配置；热应用失败可能让旧隧道已停止而新隧道未就绪，`GET /connection` 会显示错误/未运行；重启服务或修复 Cloudflare/网络后由自愈或下次启动重试。
- **隧道自愈边界。** watchdog 的 30s 轮询、连续两次 `/ready` 失败才重启、僵死日志立即重启是尽力恢复；Cloudflare 账户/Token 失效、DNS/ingress 错误、本机无网、进程被外部杀死、宿主休眠/断电都可能导致固定域名不可用。固定 URL 就绪只在启动时验证一次并依赖后续探针；不保证每个请求都经过探针。Named 模式把 Token 放入 argv 是 `cloudflared` 的调用方式，不是加密的进程间传递。
- **容器不是高可用。** `restart: unless-stopped` 依赖 Docker 守护进程运行；`init: true` 与 30s grace 只在 Docker 正常停止容器时生效；OOM、磁盘满、宿主断电、健康检查失败不会由 Docker healthcheck 自动重启；`/health` 免鉴权且只测 Node。入口的递归 chown 会改变专用卷内既有文件的属主；非 root 启动或只读卷需要宿主预置权限。`POCKETAGENT_HOME` 含 `..` 或符号链接时入口不规范化，可能 chown 到预期外的目录，用户必须保证专用性。
- **节点离线与重连。** 节点无持久待办队列：离线时调用立即失败，代理返回固定文案；离线时间/重试不由服务端排队补偿。Mac 休眠、断网、Cloudflare 长连接断开或容器重启后，连接器按有界退避重连；服务端重启会丢失节点注册与挂起调用，Mac 旧 `nodeId` 注册 404 后自动重新注册。重连复用 `nodeId` 时旧 SSE 被结束、旧挂起调用以离线错误结束，防止结果串线。节点结果只在 Mac 内存缓存 1024 条；不保证跨重启幂等或恰好一次。云端不触碰聊天、记忆、待办、日程或联网搜索通路；这些功能在节点离线时仍可用。
- **本地权限与沙箱。** 节点执行必须经真实 `PermissionManager` 明确 `allow`；`macos_calendar`/`macos_reminders` 默认 `ask`，非交互无审批时拒绝；`mac_vault_search`/`mac_vault_read` 默认 `allow`，但只访问配置中挂载的知识库目录，拒绝对越界/只读写入/符号链接逃逸的访问，搜索有词元、数量与遍历深度上限并跳过依赖/隐藏缓存目录；细节归 [SPEC-0005](SPEC-0005-clients-sync-and-tools.md)。权限缺失、畸形或异常按拒绝；本地执行异常不会拖垮连接器主循环。云端只拿回文本结果，不获得本地进程执行入口；但被允许的 `osascript` 写入仍会对真实日历/提醒产生影响，测试替身不能证明真实 TCC 授权行为。
- **误用与恢复。** `--token` 进入 argv、`--token-file` 权限不检查、`.env` 引号/`#` 截断、备份含密钥、启动日志含访问口令都是已知风险；正式部署建议环境变量/`--token-file`、`chmod 600`、受控日志与密钥保管。Cloudflared `latest` 无摘要校验，镜像供应链风险未解决。出现不一致时先停止服务并备份状态目录，再人工核对 `config.json`、`.env`、`config.json.rollback.tmp`、`tunnel.json`；不要盲目删除卷。

## 验收与未覆盖

| 证据锚点 | 覆盖范围与能说明什么 | 不能说明什么 |
| --- | --- | --- |
| [`test/tunnel-p20.test.ts`](../../test/tunnel-p20.test.ts) | 域名/Token 校验与掩码脱敏；Named 启动 argv、固定 `publicUrl`、真 `/ready`（探针成功/失败/超时/迟到）就绪判定；Quick 兼容；状态恢复与 30s 级自愈（两次失败才重启、zombie 清理）；在线热更新/竞态/停止 | 全部使用注入的 `spawn`/`fetch`/PID/时钟替身与假 `cloudflared`，不证明真实 `cloudflared`、真实 Cloudflare、真实网络超时或跨机恢复 |
| [`test/server-p20.test.ts`](../../test/server-p20.test.ts) | `/health` 免鉴权、`/connection` 鉴权与掩码；`POST /connection/tunnel/config` 的 400/413/500/502 语义、回滚旧 `config.json` 字节与权限、Token 不回显；保留/轮换/清除语义；热重启失败 502 `saved`；旧 `/connection/tunnel` 启停回归 | 回环 HTTP 与临时状态目录 + 假隧道/注入写入失败，不是真实云端、真实磁盘故障或真实浏览器设置页 |
| [`test/node-bridge-p21.test.ts`](../../test/node-bridge-p21.test.ts) | 同进程真实 `startServer` + 真实 `NodeConnector` 经真实回环 HTTP：四个代理往返、长知识库正文、离线固定提示、节点通道仅 Bearer 头（错误口令/query/未配置被拒）、断线/超时/重连/关闭、重复/畸形 SSE 帧不重复执行与结果缓存、注册/结果校验、真实 `PermissionManager` 的 allow/审批/异常拒绝、真实 `VaultManager` 白名单与符号链接逃逸拦截 | 原生 `macos_*` 在测试中为本地替身；不是跨公网、真实 Cloudflare、Docker、家用 Mac 休眠/唤醒或真实 `osascript`/TCC |
| [`test/node-bridge-cli-p21.test.ts`](../../test/node-bridge-cli-p21.test.ts) | 纯函数：`parseNodeCliArgs` 的 `--token`/`--token-file`/环境变量、帮助与错误脱敏、URL 规范与不安全形态拒绝、退避边界与脱敏 | 不启动真实 `node` 子进程、不验证真实 Node 环境文件解析、不证明 macOS 真机 `osascript` |
| [`test/p22-upload-doc.test.ts`](../../test/p22-upload-doc.test.ts)、[`test/server.test.ts`](../../test/server.test.ts) | 文档上传解析与零临时残留；通用 HTTP 入口/鉴权/SSE 回归 | 不覆盖 P20/P21 真实部署与原生路径 |

- **历史证据（非本轮执行）。** 迁移前 `docs/ROADMAP.md` 与 `docs/IMPLEMENTATION.md` 附录 E 记录 P21 的 `test/node-bridge-p21.test.ts` 21 条、`test/node-bridge-cli-p21.test.ts` 9 条同进程回环自动化通过，以及当时全套测试与类型检查数字；当前源码中这两个文件分别含 21/9 个 `it` 定义，并在本轮全量测试中通过（见 [VER-0002](../issues/verifications/VER-0002-spec-model-migration-and-regression.md)）。P20 的历史记录只做静态校验（入口 `sh -n`、隔离 `docker compose config`）与离线定向测试，明确未实际构建镜像、未连接真实 Cloudflare、未做真实浏览器/移动端验证。所有历史数字与状态汇总在 [VER-0003](../issues/verifications/VER-0003-historical-phase-acceptance-and-gaps.md)，**不是本轮执行结果**；本轮迁移运行了全量 `pnpm test`（含 `test/server-p20.test.ts`、`test/tunnel-p20.test.ts`、`test/node-bridge-p21.test.ts`、`test/node-bridge-cli-p21.test.ts` 等，见 [VER-0002](../issues/verifications/VER-0002-spec-model-migration-and-regression.md)），但未运行 Docker、cloudflared、真实 Cloudflare 或真实设备。
- **明确未验收（见 [IDEA-0002](../issues/ideas/IDEA-0002-real-environment-acceptance-p20-p21.md)）。** 真实 Docker 构建/启动/卷迁移/健康检查/SIGTERM/断电重启/镜像下载与 registry 可达性；真实 Cloudflare Named Tunnel、固定域名、边缘就绪、长连接/SSE 经隧道/反代的行为、真实浏览器；跨公网 Mac 节点、NAT、休眠/唤醒、真实 `osascript` 日历/提醒授权与写入、macOS TCC 与合盖后的重连；备份恢复演练；`#`/引号 Token 与 `.env` 的真实往返；SELinux/只读卷/NFS/非 root 等容器变体。日常 `curl` 部署成功或 `/health` 返回 200 不能替代这些验收。
- **改动契约。** 改变配置字段/状态码/保存回滚语义、隧道参数与就绪判定、镜像/入口/卷权限、节点路由鉴权/字段/离线语义/重连退避/权限或沙箱，须同步更新本 SPEC、[ADR-0006](../decisions/ADR-0006-cloud-node-proxies-local-capabilities-without-cloud-execution.md)（若改变职责或保证）、相关测试与真实环境验收记录；不要只改部署文档或只改一端实现。
