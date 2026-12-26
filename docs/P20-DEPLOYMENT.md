# P20：固定域名 Named Tunnel 与 Docker 常驻部署

本文是 `pocketagent serve` 的部署与故障排查说明。**当前交付只完成源码、离线单测、类型检查与静态配置验证；没有在真实云主机、Docker daemon、真实 Cloudflare 隧道或真实浏览器中做过端到端验收。** 下文命令是部署步骤，不代表本次已经执行成功。

## 1. 两套凭据，不要混用

| 凭据 | 用途 | 保存位置 |
| --------- | ------- | --------- |
| `POCKETAGENT_TOKEN` | PocketAgent 自己校验 Web/API 访问的 Bearer 口令（登录链接中也称为访问口令） | 启动环境或状态目录 `.env`；只在服务启动时读取 |
| `CLOUDFLARE_TUNNEL_TOKEN` | `cloudflared` 连接 Cloudflare Named Tunnel 的 Token；它本身不校验 PocketAgent 的 HTTP 请求 | 状态目录 `.env`，可在设置页填写 |
| `publicDomain` | 固定公网 origin，如 `https://pa.example.com` | 状态目录 `config.json` |

公网可达后，**必须另外设置足够随机的 `POCKETAGENT_TOKEN`**，否则隧道只是把没有访问口令的服务暴露出去。建议使用 `openssl rand -hex 32` 生成的十六进制/URL-safe 值；`POCKETAGENT_TOKEN` 与模型 Key 由 Node 环境文件加载，不要放 `#`、整值首尾成对引号或多余空白（见第 6 节）。`/health` 故意免鉴权，只用于存活探针，返回内容不代表模型或隧道健康。

## 2. Docker Compose 部署

前提：云主机为 Linux amd64/arm64，已安装并启动 Docker Engine 与 Compose v2；构建时能访问 Node/npm registry、Debian apt 源与 GitHub Releases（或可用的镜像/代理）。**先看第 5 节的构建与运行限制再用于生产。**

```bash
# 在仓库根目录；创建专用持久化目录，只让当前用户读写。
install -d -m 700 pocketagent-data

# 先生成访问口令并安全保存（例如密码管理器），再写入专用状态目录的 .env。
# 下面的 <64位十六进制随机值> 是占位符，不是可直接使用的口令。
umask 077
printf 'POCKETAGENT_TOKEN=%s\n' '<64位十六进制随机值>' > pocketagent-data/.env
chmod 600 pocketagent-data/.env

# 构建并后台启动；固定 cloudflared 版本时可在命令前设置 CLOUDFLARED_VERSION=<实际发行版本>。
docker compose up -d --build

docker compose ps
docker compose logs --tail=80 pocketagent
```

Compose 默认行为：

- 镜像 `pocketagent:local`，服务名 `pocketagent`；`init: true` 让 tini 作 PID 1 转发信号，停止宽限为 30 秒。
- `restart: unless-stopped` 在 Docker 自身运行时处理异常退出；健康检查是容器内 Node `fetch('http://127.0.0.1:4318/health')`。
- 只把 HTTP 发布到云主机 `127.0.0.1:4318`（可用 `POCKETAGENT_HTTP_PORT` 改宿主端口）。**不要**改为 `0.0.0.0:4318`，公网入口应只有 Cloudflare 固定域名。
- 只把仓库下的 `./pocketagent-data` 挂载到 `/data/.pocketagent`。会话/工作区数据、`memory.db`、`todos.db`、`config.json`、`.env` 等都在这里；不要挂载含其他程序文件的宿主目录。
- 镜像内 Node 固定监听 `0.0.0.0:4318` 才能被宿主机端口映射到；鉴权由 `POCKETAGENT_TOKEN` 负责。
- 容器入口只在主命令为 `node` 时按实际 `POCKETAGENT_HOME` 注入 `--env-file-if-exists=<状态目录>/.env`；镜像默认 `/data/.pocketagent`，覆盖该环境变量时仍读取覆盖后的目录。
- 根 `.env.example` 只作示例，`.dockerignore` 排除根 `.env`，不会把本机密钥打进镜像。Compose 自身会读取项目根 `.env` 做变量替换；不要把云隧道 Token 或访问口令放进 Compose 的 `environment:` 或构建参数，不要提交任何真实 `.env`。

容器首次启动时，入口以 root 仅准备状态目录并**递归** `chown -R pocketagent:pocketagent`（容器内 UID/GID 10001），然后 `gosu` 降到非 root 运行 Node。若改用 `user:` 非 root 启动，入口不会 chown，宿主挂载目录必须事先给该 UID/GID 可写权限。

### 配置固定域名

1. 在 Cloudflare Zero Trust 创建 Named Tunnel，为它配置 Public Hostname（例如 `pa.example.com`），origin 指向 `cloudflared` 同容器内的 `http://127.0.0.1:4318`，并按 Cloudflare 要求完成 DNS 路由。不要把 Token 或真实控制台截图写进工单/仓库。
2. 在云主机本机浏览器打开 `http://127.0.0.1:4318`（或通过 SSH 本地端口转发访问），用访问口令登录，进入 **⚡ 模型与连接 → 固定域名隧道（Named Tunnel）**。
3. 填写固定公网 origin（仅 `https://`、无端口/路径/查询串/账号密码）与 Cloudflare Token，点 **保存并应用**。成功时 Token 只显示掩码；保存后清空页面输入框。已有 Token 时留空保存表示保留；**清除 Token** 会发送 `token: null`，保留域名并尝试停止 Named 隧道/回退 Quick。域名留空保存会删除固定域名设置。
4. 服务会写状态目录并尝试热应用。若 Named 域名和 Token 都已配置，下次 `serve` 启动会自动尝试拉起固定隧道；只想用临时 Quick 隧道时，可清空域名或 Token，或至少不配置 Named 两项。`POCKETAGENT_TUNNEL=1` / `--tunnel` 还会在没有 Named 配置时自动启动 Quick 隧道。

## 3. 接口与保存语义

除 `/health` 外保护路由（包括配置接口）沿用 PocketAgent 的访问口令鉴权。`GET /connection` 返回连接信息及 `tunnel` 状态；状态中的 Token 只有是否已配置和掩码，不回显明文。

`POST /connection/tunnel/config` 接受 JSON 对象，最大 64 KiB，只允许两个字段：

```json
{ "publicDomain": "https://pa.example.com", "token": "<Cloudflare Tunnel Token>" }
```

- `publicDomain` 必填，为字符串或 `null`；`null`/空串关闭固定域名。非法、非 HTTPS、带路径或 userinfo 等返回 400 固定文案。
- `token` 可省略：**省略保留原 Token**；传非空字符串更新 Token（允许非空白可见 ASCII，最长 4096 字符，保存前去首尾空白）；传 `null`、空串或仅空白清除 Token。
- 未知字段、类型错误或非法 JSON 返回静态 400，不把用户输入拼进错误。Token 不写日志、不写 `config.json`、不进 localStorage/URL。
- 保存成功但热应用失败返回 502：`saved: true`、`changed: true`、`restarted: false`，并附安全的 `tunnel` 状态或固定兜底文案；配置已落盘，重启服务/容器会重新读取，不要误以为保存失败而反复输入密钥。
- 已运行配置未变时可能返回 `changed: false, restarted: false`；保存后未运行状态由前端提示是否需要手动开启。

### 双文件保存不是跨文件事务

`config.json` 与 `.env` 是两个文件。当前实现先在内存保留原 `config.json` 的字节与 `0777` 内权限位，再写新域名；若 Token 更新失败，尝试用 `config.json.rollback.tmp` 原子恢复旧字节与权限（原来没有该文件则删除新建文件），最后报告“保存 Cloudflare 隧道令牌失败”。回滚也失败时报告“固定域名配置回滚失败”，此时两个文件可能不一致，需要人工检查。域名写入本身失败报告“保存固定域名配置失败”。

边界：进程若恰在两次 rename 间被强杀，或磁盘/权限同时阻止回滚，无法保证自动恢复；临时文件固定名字、不是多进程并发锁；不保留 setuid 等特殊位，不解决符号链接竞态；`.env` 更新自身不参与同一事务，可能已写入 Token 而配置回滚；非 POSIX 文件系统 chmod 可能被忽略。操作期间不要并发修改状态目录，重要变更前先备份。保存并不会自动回滚已写入的 `.env` 中旧的其他键；`.env` 更新会保留其他有效行但可能重排/丢弃纯空行。

## 4. 隧道运行与日志

- 未配置固定域名且无固定 Token 时维持原有 Quick Tunnel 随机地址；Named 模式需要固定域名与 Token 同时具备，启动参数为 `cloudflared tunnel --no-autoupdate --metrics 127.0.0.1:0 run --token <TOKEN>`。**Token 出现在本机进程 argv，同机可查看进程参数的用户/监控可读；这是 cloudflared 的调用方式，不是加密的进程间传递。**
- Named 模式要等边缘连接探针成功才标记 ready；固定 `publicUrl` 使用配置的 origin，不信任 stderr 中出现的随机地址。后台保留原有 30 秒/探针自愈循环；`tunnel.log`/`tunnel.json` 位于状态目录（`tunnel.json` 为 0600），日志和状态错误不回显 Token 或底层异常。尽量不要把完整启动日志转发到不受信任的位置：`serve` 的启动行含 `/?token=<访问口令>` 的 Web 链接，需按敏感日志保护。
- 修改域名或 Token 会请求停止旧隧道并热启动新配置；停止/启动失败不会反向回滚已保存配置。自愈只能修复短期进程/网络错误，不保证 Cloudflare 账户、DNS 或 ingress 配置正确。

## 5. Docker 构建、常驻与可移植性限制

这些文件目前只做了静态校验（入口 `sh -n`、隔离的 `docker compose config`）。**镜像构建、下载、容器启动、卷迁移、健康检查、SIGTERM 停止、断电重启和真实固定域名均未运行验证。**

- `Dockerfile` 是多阶段构建：Node 22 bookworm slim、根项目按 pnpm lock 安装并编译 `build:core`、单独生产依赖阶段、Web 在 `apps/web` 按 npm lock 构建静态文件。`Dockerfile` 假设仓库现有脚本、lock 文件与 Web 产物路径，当前 Linux 上的 frozen lock / npm registry / 构建脚本兼容性未验证；需要联网安装依赖。
- cloudflared 使用官方 GitHub 静态二进制，默认 `latest`，仅按架构 `amd64|arm64` 选择下载、curl 成功并要求 `--version` 可执行，**没有 checksum 或签名校验**。生产建议用 `CLOUDFLARED_VERSION=<实际发行版本>` 固定版本（对应 Compose 的 build arg），并在构建管线加哈希校验/镜像扫描；`latest` 不可复现。
- 最终镜像带运行时 `node_modules`、`dist`、`apps/web/dist`、cloudflared、gosu；安装 `ca-certificates`。运行时以 UID/GID 10001 非 root 执行 Node；安装脚本只为入口降权而保留 gosu。
- Compose 的 `restart: unless-stopped`、`init: true`、30 秒 grace 是设计保障：Docker 守护进程本身必须开机运行，桌面 Docker/OrbStack 休眠或退出时不会“常驻”；宿主断电/磁盘满、OOM、健康检查连续失败后仅记录不健康而不会自动由 Docker 重启（Docker healthcheck 本身不执行重启策略）、Cloudflare 侧故障等需另行监控。**不保证个人桌面或 Android 设备常驻**，云主机仍应配置外部存活监控与备份。
- `/health` 只证明 Node HTTP 进程能返回；不代表 cloudflared 已连接、Named 路由正确或模型可用。Docker 的 HEALTHCHECK 只查到 Node。
- 专用挂载目录权限/属主、SELinux、AppArmor、根用户 squash、只读卷、NFS/网络文件系统、符号链接、Windows/macOS 宿主 bind 行为、非 root `user:`、`gosu` 与 tini 信号链均未在真实 Docker 验证。入口拒绝非绝对 `POCKETAGENT_HOME` 与 `/`，会修剪尾斜杠，但不会完全规范化 `..` 或符号链接；**绝不把 `POCKETAGENT_HOME` 指向 `/`、系统目录、家目录或混用目录**，因为递归 chown 会改属主。建议专用空目录且 `chmod 700`；默认目录由镜像创建为 0700，既存 bind 目录的权限不会被 `chown` 自动改为 0700。
- Node `ensureStateDir` 及 UI 保存的 `.env`/`config.json` 目标为 0600，但不改变既有父目录权限；本机使用时也可手动 `chmod 700 ~/.pocketagent`。数据库/日志与工作区的保护取决于系统用户/卷权限，没有额外的卷加密。

### 备份、升级与清理

- 升级前停止服务并备份整个专用状态目录（含隐藏文件 `.env`、`config.json`、数据库与 `pocketagent-data`）。`docker compose stop` 后复制目录；恢复时保持文件属主/权限，启动时入口会为 root 启动重新 chown。备份含明文 Token 与模型 Key，按密钥保管，不要放入仓库或公共工单。
- 不要只备份 `config.json` 而漏掉 `.env`：Named Token 在 `.env`；只备份 `.env` 则域名/其他配置缺失。
- `docker compose up -d --build` 可重建镜像并复用卷；`docker compose down` 默认保留卷，**不要随意 `down -v` 或删除 `pocketagent-data`**。迁移到新云主机需同时迁移卷内容和访问口令（可在密码管理器/新 `.env` 中重建）。

## 6. Token 字符集与 Node 环境文件的已知限制

`normalizeTunnelToken` 接受 trim 后的可见 ASCII（含 `#`、成对引号），但存储/重启的完整往返并非对每个字符都安全：

- `upsertEnvSecret` 以原始 `KEY=value` 行写入，Node 的 `--env-file-if-exists` 在启动时加载 `.env`；Node 的环境文件解析会剥离整值外层成对引号，并把未转义 `#` 后的内容当作注释/截断。因此经 Node 加载的 `POCKETAGENT_TOKEN`、模型 Key 等若含 `#` 或整值首尾引号，可能被截断/改变。**不要用这些字符构造口令或模型 Key**；PocketAgent 的访问口令请使用十六进制/base64url 等安全字母表。
- Cloudflare Token 由隧道管理器直接读状态目录 `.env` 的原始行（最后同名值生效、去一层成对引号），不依赖 Node 注入的 `process.env` 副本。这可保留多数 `#` 等内容，但整值首尾引号在首次保存的输入值与重启后读回值之间会被剥掉一层，可能造成“会话内可用、重启后 Token 不一致/不 ready”；含这些字符的任意 Token 没有经过真实隧道验收。优先使用 Cloudflare 控制台给出的原始 Token（通常是受限字符集），不要额外包引号或手动改字符。
- 服务端/子进程的日志、状态不输出 raw Token；但 cloudflared argv 可见、启动日志里的 Web 登录链接包含访问口令。shell 历史、环境转储、进程参数与备份仍可能泄露凭据，请按生产密钥管理。
