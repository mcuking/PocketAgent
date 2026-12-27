---
id: IDEA-0002
type: idea
title: P20/P21 真实云主机、隧道与家用 Mac 原生验收
status: inbox
date: 2026-12-27
summary: 用真实 Docker 构建、Cloudflare Named Tunnel、跨公网 Mac 节点与 osascript 验证离线/回环测试覆盖不到的部署与原生路径。
related: [SPEC-0006, ADR-0006, VER-0003]
---

# IDEA-0002：P20/P21 真实云主机、隧道与家用 Mac 原生验收

> 本 Idea 是待证伪的验收探索，不是已排期任务、规格或已批准决定。当前 `status: inbox`，**尚未执行任何真实云主机、Docker、Cloudflare 或 Mac 原生验收**；下列步骤是证据计划，不是本轮结果。

## 触发背景与已观察事实

P20（固定域名隧道与 Docker 常驻）与 P21（端云执行节点）已落源码，迁移前记录显示离线/回环测试通过（历史证据，非本轮执行），但真实运行环境中的关键假设没有被验证。迁移前 `docs/P20-DEPLOYMENT.md`、`docs/ROADMAP.md` P20/P21 与 `docs/IMPLEMENTATION.md` 附录 E 明确把以下路径标为未验收；[SPEC-0006](../../specs/SPEC-0006-tunnel-docker-and-cloud-node.md) 以当前源码记录了实际行为，[ADR-0006](../../decisions/ADR-0006-cloud-node-proxies-local-capabilities-without-cloud-execution.md) 说明为何采用“云端只代理、Mac 出站执行”。

已观察到的证据与边界：

- **P20 测试是注入替身。** 实现位于 [`src/tunnel.ts`](../../../src/tunnel.ts) 的 `QuickTunnelManager`；[`test/tunnel-p20.test.ts`](../../../test/tunnel-p20.test.ts) 使用注入的 `spawn`/`fetch`/PID/时钟与假 `cloudflared`，验证 Named/Quick 参数、固定 `publicUrl`、`/ready` 就绪与 30s 级自愈；[`test/server-p20.test.ts`](../../../test/server-p20.test.ts) 用真实回环 HTTP 与临时状态目录验证 `/connection`、配置保存/回滚/脱敏与 502 `saved` 语义。它们不证明真实 `cloudflared`、真实 Cloudflare 边缘连接、DNS/ingress、容器镜像或真实磁盘故障。
- **容器交付物只做过静态文件检查。** 迁移前记录只做了入口 `sh -n` 与隔离的 `docker compose config`；`Dockerfile` 的多阶段构建（pnpm frozen lock、npm ci、`CLOUDFLARED_VERSION` 下载、`--version` 断言）、`docker compose up -d --build`、卷权限、健康检查、SIGTERM、断电重启、备份恢复均未真实运行（见 [`Dockerfile`](../../../Dockerfile)、[`docker-compose.yml`](../../../docker-compose.yml)、[`docker-entrypoint.sh`](../../../docker-entrypoint.sh)）。
- **P21 回环测试不经过真实网络与系统调用。** 实现位于 [`src/node-bridge.ts`](../../../src/node-bridge.ts)（节点路由在 [`src/server.ts`](../../../src/server.ts)）；[`test/node-bridge-p21.test.ts`](../../../test/node-bridge-p21.test.ts) 在同一进程启动真实 `startServer` 与真实 `NodeConnector`，经真实 loopback HTTP 验证注册、SSE 派发、结果回传、离线/超时/重连、权限与知识库沙箱；但原生 `macos_*` 工具在测试中是本地替身，[`test/node-bridge-cli-p21.test.ts`](../../../test/node-bridge-cli-p21.test.ts) 只测纯函数。真实跨公网 NAT、Cloudflare 长连接、Mac 休眠/唤醒、真实 `osascript` 与 TCC 授权、容器重启后节点重连均未执行；迁移前文档记录的历史回环条数（21/9）只是历史证据，汇总见 [VER-0003](../verifications/VER-0003-historical-phase-acceptance-and-gaps.md)。
- **条件性事实（来自源码，需真实验证）。** 隧道要有 `/ready` 返回 `readyConnections >= 1` 才标 ready，watchdog 每 30s 探一次、连续两次失败才重启；节点未连接时立即返回固定离线提示、连接器 500ms 起步的指数退避、稳定在线 ≥5s 才清失败计数；这些在替身/回环下成立，但真实网络抖动、代理缓冲、休眠唤醒、TCC 弹窗可能改变结果。

## 可证伪假设与问题

1. **Docker 可构建、可启动且卷持久化成立。** 在真实 Linux amd64/arm64 云主机（或等价真实 Docker Engine）上按当前 `Dockerfile`/`docker-compose.yml` 构建与启动：若构建在 `pnpm install --frozen-lockfile`、`apps/web` 的 `npm ci`、`build:core`、cloudflared 下载或 apt 源任一环节失败，则“当前交付可部署”的推断被证伪，需修复构建或调整记录；若启动成功，还需观察健康检查、`/health`、非 root 进程、卷内状态与重启后保留。**成功判据**：指定版本可重复构建、容器 healthy、`docker compose restart`/`stop`+`up` 后会话/数据库/配置保留、SIGTERM 在宽限内退出且无孤儿 cloudflared、备份副本可在新目录恢复。**无结论判据**：构建成功但缺少外网/权限导致下载失败，或宿主环境不满足前提，应记录为 blocked 而不是通过。
2. **真实 Cloudflare Named Tunnel 能提供固定域名并可被浏览器使用。** 用真实 Cloudflare 账户创建 Named Tunnel、Public Hostname 与 DNS；在设置页保存真实域名与 Token。若固定域名无法打开、长期停留在未就绪/反复重启、SSE 经 Cloudflare 被缓冲导致 `/events` 不推送但 `/sync` 轮询仍可恢复、或重启后 Token 读回不一致导致不 ready，则“注入 `/ready` 通过即可靠”的假设被证伪。**成功判据**：真实域名 HTTPS 访问、登录后 Web 可用、重启服务自动恢复 Named、实际浏览器经固定域名完成一次任务且状态两种轨都收敛、Token 未出现在状态/HTTP 响应正文（argv/日志按已知边界检查）。**无结论**：无域名/无 Cloudflare 账号/费用未获授权。
3. **跨公网 Mac 节点在真实家庭网络与休眠后可恢复。** 云主机与家用 Mac 经公网连接，运行 `pocketagent node --connect https://<固定域名>`，真实触发 `macos_calendar`/`macos_reminders` 与 `mac_vault_*`。若出现注册成功但下行流很快断开、退避封顶后不再恢复、合盖唤醒后长时间离线、云端仍显示在线但调用超时、或真实 `osascript` 因 TCC 授权/语言环境失败，则回环测试的“重连/离线/原生可用”推断不成立。**成功判据**：跨公网四工具往返成功；真实日历/提醒按 `ask` 弹本地确认后写入并在系统应用可见；Mac 合盖/断网后调用立即返回固定离线文案，开盖后自动恢复；重复 `callId` 不重复执行；日志/错误不泄露 Token。**失败判据**：出现挂起不返回、云端误报成功、权限被绕过、Token 进入 URL/日志响应正文。
4. **备份/恢复与凭据字符往返可操作。** 在真实状态目录与 `.env` 上执行 `docker compose stop` 后备份、恢复、升级镜像，并在受控测试值（非真实密钥）中验证 `#`、整值成对引号、BOM/CRLF、`--token-file` 的往返。若含 `#` 或引号的访问口令/模型 Key 在重启后被截断或改变、或备份遗漏 `.env` 导致 Named 不再 ready，则现有文档警告成立但“任意字符安全”不成立；**成功判据**是文档中的安全字母表在真实重启后保持可用。此项不要求支持所有字符，只要求明确边界。
5. **容器安全边界在真实宿主上成立。** 观察入口在 root 启动时对专用卷递归 chown、`gosu` 降权、只读卷/SELinux/非 root `user:` 等场景。若出现宿主目录被误改属主、权限不足导致启动失败、或 `POCKETAGENT_HOME` 含 `..`/符号链接造成意外 chown，则必须记为 Incident 并修正入口/文档；当前明确不保证这些未验证变体，不能把它们算作通过。

## 范围、非目标与成本上限

- **范围：** 一台真实云主机（Linux amd64 或 arm64，Docker Engine + Compose v2）、一个真实 Cloudflare 账号与测试域名、一台真实家用 Mac（macOS，可合盖/唤醒）、真实浏览器（桌面或手机）；只验收 P20 与 P21 的部署/隧道/节点路径，以及与其直接相关的备份恢复和凭据往返。
- **非目标：** 不验收 P22 Android 真机/分享/缓存（[IDEA-0004](IDEA-0004-android-real-device-and-p22-remaining-branches.md)）、P23 真实订阅/推送/出站安全（[IDEA-0003](IDEA-0003-real-third-party-delivery-and-outbound-safety.md)）、P19 真实 embedding 供应商与召回质量；不做多主机高可用、压测、多租户或长期 7×24 线上监控；不在本轮迁移中改产品行为，先取证再决定是否修复。
- **成本与授权：** 真实云主机与域名可能产生费用，Cloudflare 账户、DNS、TLS 与云主机凭据必须由用户提供或明确授权；**本 Idea 不擅自购买资源、不调用付费 API、不改动用户真实生产状态目录或线上服务**。需要使用隔离测试域名/临时状态目录/测试日历与测试知识库目录；若只能使用个人真实数据，应先脱敏并取得明确同意。预计执行窗口约 1–2 个工作日（不含云资源开通与域名/证书等待），失败重试时间另计。

## 最小 Spike 与证据计划

按“先静态、再真实构建、再真实网络、再原生能力”的顺序，每一步记录环境版本、命令、退出码、关键输出与限制，不记录密钥：

1. **基线与静态：** 记录仓库提交/工作区、OS/CPU、Node/pnpm/Docker/Compose/cloudflared 版本；在真实主机上跑 `sh -n docker-entrypoint.sh`、`docker compose config`；核对 `CLOUDFLARED_VERSION` 固定值与下载可达性。
2. **真实构建与容器：** 在云主机（或等价 Linux Docker）执行 `docker compose build --no-cache`（固定 `CLOUDFLARED_VERSION` 并在构建管线记录下载哈希时更好），记录镜像大小/层与失败日志；`docker compose up -d`；检查 `docker compose ps`、`docker compose logs`、`GET /health`、容器用户与卷属主。创建测试会话/记忆/配置后执行 `docker compose restart`、`stop`+`up`，核对状态保留；发 SIGTERM 计时观察是否在 30s 宽限内退出且无残留 `cloudflared`；执行一次完整备份→复制到新目录→恢复启动的演练（测试数据不含真实密钥）。
3. **真实 Named Tunnel 与浏览器：** 按 Cloudflare 控制台步骤创建 Named Tunnel/Public Hostname/DNS，在设置页保存测试域名与真实 Token（只输入到界面，不写入命令历史/工单），观察 `GET /connection` 的 `tunnel` 状态、`/ready` 探针、30s 自愈与重启后自动恢复；用真实浏览器经固定域名登录，完成一次不含真实数据的任务，确认 `/events` 与 `/sync` 都收敛、刷新/断网重连后可恢复。记录可观测现象（不截图含 Token 的界面）。
4. **真实 Mac 节点：** 在 Mac 上以 `POCKETAGENT_TOKEN` 或 `--token-file`（`chmod 600`）运行 `node dist/cli.js node --connect https://<测试域名>`，对照云端 `GET /nodes` 与日志；真实触发四个工具（日历/提醒用专用测试日历并接受本机 TCC 询问，知识库用专用测试目录）；用 CDP/网络手段或测试替身不能替代真实调用；断开 Wi‑Fi、合盖/开盖、重启容器后观察离线文案、自动重连与重试；检查本地 `audit.jsonl`、云端响应脱敏与 argv 可见性。
5. **凭据往返与安全边界：** 仅用非真实测试值验证安全字母表（hex/base64url）与危险字符（`#`、首尾引号、换行、BOM）在保存→重启→读回后的行为，核对文档/SPEC 是否准确；检查 `tunnel.json` 权限与内容、`tunnel.log`/启动日志敏感性、`/connection` 鉴权、节点路由拒绝 query token 与错误口令。对真实 Token 不打印、不保存到本记录。
6. **停止条件：** 任一阶段出现真实缺陷且会误导生产使用（鉴权绕过、Token 回显、权限被绕过、状态丢失、构建不可复现）即停止扩展验证，转为 Incident 草稿并优先最小修复；环境不具备（无云主机、无域名、无 Mac 可合盖）则标 `blocked` 并写清缺哪项，不用替身结论冒充。

## 验收、淘汰与去向

- **晋升为 Verification：** 当上述 1–5 有真实环境、真实版本、命令/退出码/可核对输出与明确未覆盖清单时，新增或更新 VER（或由 Lead 安排）；结果可为 `passed`（仅就实际范围）、`failed` 或 `blocked`，不得把局部通过写成整体 `passed`。
- **转 Incident/ADR：** 发现部署/隧道/节点协议的真实缺陷时，先按 Incident 记录现象、复现与根因，再决定最小修复；若需要改变职责/鉴权/传输/离线队列/恰好一次语义，另立 ADR，不能在本 Idea 里静默改契约。
- **淘汰或 parked：** 若用户明确不部署云主机/不使用 Cloudflare 或没有可控 Mac，可将本 Idea 标 `parked` 或 `rejected` 并写明理由；若真实环境证明 P20/P21 不满足目标（例如家庭网络/Cloudflare 不可用且无替代），保留否定证据，更新 ARCH/SPEC/ADR 的边界，不把未验收写成已支持。
- **去向：** 结果回写 [SPEC-0006](../../specs/SPEC-0006-tunnel-docker-and-cloud-node.md)、[ADR-0006](../../decisions/ADR-0006-cloud-node-proxies-local-capabilities-without-cloud-execution.md)、[VER-0003](../verifications/VER-0003-historical-phase-acceptance-and-gaps.md)（历史之外新增当前证据）与 [IDEA-0004](IDEA-0004-android-real-device-and-p22-remaining-branches.md)/[IDEA-0003](IDEA-0003-real-third-party-delivery-and-outbound-safety.md) 的交叉引用（如相关）。

## 当前状态与限制

- **状态：** `inbox`；截至 2026-12-27 迁移交付时**未执行**任何真实云主机、Docker、Cloudflare、跨公网或真实 `osascript` 验收；没有新增真实环境证据，也没有已知真实环境缺陷结论。
- **已有证据：** 只有源码、离线单测、静态配置检查与同进程真实回环 HTTP 自动化（见 [SPEC-0006](../../specs/SPEC-0006-tunnel-docker-and-cloud-node.md) 的验收表与 [VER-0003](../verifications/VER-0003-historical-phase-acceptance-and-gaps.md) 的历史汇总）；它们不能证明本 Idea 的真实路径。
- **限制：** 真实云/域名/账户费用与凭据需另行授权；Mac 休眠/TCC 行为依赖具体 macOS 版本与网络；Cloudflare 产品行为可能变化；Docker/Compose/Node 版本差异可能影响构建；本记录不承诺解决这些环境问题，只要求如实取证与边界回写。
