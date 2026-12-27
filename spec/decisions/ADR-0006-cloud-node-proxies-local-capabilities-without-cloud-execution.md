---
id: ADR-0006
type: adr
title: 云端只代理本机能力，由本地节点出站执行
status: accepted
date: 2026-12-27
summary: macOS 原生工具只在本地权限与沙箱内执行，云端仅保留代理；离线立即失败不排队，不保证跨重启恰好一次。
related: [SPEC-0006, IDEA-0002, VER-0003]
---

# ADR-0006：云端只代理本机能力，由本地节点出站执行

> **基线回溯建档**：本记录依当前源码（`src/node-bridge.ts`、`src/tools.ts`、`src/server.ts`、`src/serve.ts`、`src/cli.ts`、`src/permissions.ts`、`src/vaults.ts`、`src/macos-tools.ts`）、同进程回环自动化测试与迁移前 `docs/IMPLEMENTATION.md` 附录 E、`docs/ROADMAP.md` P21、`docs/ALIGNMENT.md` 的记载重建，用于说明现行职责边界与取舍，**不是当时的架构评审、批准或投票记录**。哪些备选在历史上被逐一正式讨论过已不可考；下文按当前约束重建现实可选路径及淘汰原因，不编造会议、日期或一致同意。行为契约与上限见 [SPEC-0006](../specs/SPEC-0006-tunnel-docker-and-cloud-node.md)。

## 背景、驱动因素与边界

P20 之后，核心大脑可以常驻在云主机上：手机随时连云端，不必等家里的 Mac 开机。但用户的日历、提醒事项与个人知识库在本机 Mac 上，云主机既没有这些文件，也不应持有读取它们的凭据或 AppleScript 执行能力。需要让云端的 Agent 在用户需要时“够得着”家里 Mac 的这四类能力，同时不让云端变成远程代码执行入口。

可观察到的事实（源码与测试锚点）：

- `src/tools.ts` 的 `NODE_LOCAL_TOOL_NAMES` 只有 `macos_calendar`、`macos_reminders`、`mac_vault_search`、`mac_vault_read`；`createRemoteNodeTools()` 只生成同名代理，真实 `ToolSpec.run` 仅存在于 `getNodeLocalTools("darwin")`；`serve.ts` 的云端 `ToolRegistry` 只注册代理与 MCP 工具，不注册本机原生实现。
- `src/node-bridge.ts` 的 `NodeBridgeHub` 只在内存中登记节点与挂起调用；`NodeConnector` 由 `pocketagent node --connect` 从 Mac 主动出站建立 `GET /nodes/stream` SSE 长连接，接收 `event: call` 并在本地 `PermissionManager` 与真实 `VaultManager` 内执行，再经 `POST /nodes/result` 回传。服务端路由只接受 `Authorization: Bearer`，不接受查询串口令；未配置口令时关闭节点通道。
- 离线时 `invoke()` 立即以 `NodeOfflineError` 拒绝，代理转成固定文本 `Mac 本地节点当前离线/合盖，请开盖后再读取本机文件`；不存在本地队列或自动补发。挂起调用在节点断线/重连/服务关闭时立即以离线错误结束；单次调用默认 60s 超时。
- 回环证据：`test/node-bridge-p21.test.ts`（21 个 `it` 定义）在同进程启动真实 `startServer` 与真实 `NodeConnector`，经真实 loopback HTTP 验证注册、SSE 派发、结果回传、重连退避、超时、重复调用、权限拒绝与知识库沙箱；`test/node-bridge-cli-p21.test.ts`（9 个 `it` 定义）覆盖参数、URL、退避与脱敏纯函数。原生工具在测试中是本地替身；真实 Cloudflare/Docker/跨公网 Mac/休眠唤醒/真实 `osascript` 均未验收（[IDEA-0002](../issues/ideas/IDEA-0002-real-environment-acceptance-p20-p21.md)）。

边界与假设：目标是单用户自托管（一个云端服务、一台或少数几台自有 Mac），不是多租户平台；只解决“云端 Agent 使用本机四类能力”，不解决把 Mac 数据完整同步到云端，也不把任意 shell/文件系统暴露成远程工具。云主机与 Mac 之间的网络由用户已有的 Cloudflare 隧道/反向代理承担，本仓库不控制其中间设备。

## 备选方案及取舍

### 备选 A：保持单机本地服务，不做端云（现状基线）

所有能力都在 Mac 本机的 `pocketagent serve` 上，手机通过局域网/Tailscale/Quick 隧道连它。这样做没有额外协议与信任边界，Mac 合盖时整个服务也不可用。淘汰原因：它无法满足“云主机 7×24 在线、手机随时可用，同时需要时再用本机能力”的目标；把 Mac 合盖或休眠变成整个助理不可用，是 P20/P21 要解决的核心问题。本方案保留为未部署云端时的默认形态，不需要节点协议。

### 备选 B：云端直接执行本机命令，或把 AppleScript 执行能力保存到云端

在云主机上执行 `osascript`、把日历/提醒脚本与知识库访问凭据放到云端，或者让云端通过某种跳板直接跑本机命令。收益是无需 Mac 常驻连接，调用路径短。淘汰原因：云主机在物理上访问不到家里 Mac 的文件与系统应用，除非先另建通道；把 AppleScript 能力/本机凭据搬上公网服务，等于把“云端被攻破”扩大为“家里 Mac 被远程执行”，与本地优先、最小权限和凭据只属于运行期本机的原则冲突；而且云端容器通常没有 macOS 的 TCC 授权、Calendar/Reminders 数据库与系统 `osascript`，桥接也无法冒充真实原生能力。

### 备选 C：在 Mac 入站暴露服务或端口映射，让云端直连本机

在 Mac 上起一个带鉴权的本地 HTTP 服务，通过公网 IP、端口转发、DDNS、FRP 或 Tailscale 暴露给云主机，由云端同步调用。收益是协议直观、可复用普通请求/响应，离线时连接错误明确（也可选择重试）。淘汰原因：要求家庭网络具备可达路径并开放入站端口，在运营商 NAT/公司网络/防火墙下不可靠；新增一个面向公网的入站攻击面与证书/权限配置负担；仍要把 Node 路由的 Bearer 鉴权、白名单、沙箱与审计在第二套服务里重做，容易与主服务权限漂移。出站长连接让 Mac 不需要公网 IP 或端口映射，天然适合家庭网络。

### 备选 D：云端代理 + Mac 出站 SSE（选中）

云端保留同名代理工具，把调用写进已建立的 SSE 下行流；Mac 主动连接云端，收到调用后在本地真实权限、工作区与知识库沙箱内执行并经上行 POST 回传。收益：不需要入站暴露；复用同一 `POCKETAGENT_TOKEN` 与请求头鉴权；原生工具与权限审计仍在 Mac；离线可以立即给出确定提示而不挂起对话；实现只用 Node 内置模块，无第三方依赖。代价是 Mac 必须保持在线且能维持长连接（休眠/断网/代理超时都会掉线），需要退避重连、超时、去重与错误脱敏；这正是本决定接受的主要成本。

### 备选 E：把 Mac 数据同步到云端，在云端执行

把日历/提醒事项与知识库文件增量同步到云端数据库或对象存储，云端直接查询/写入。收益是离线也能读、无须长连接。淘汰原因：个人知识库与日历属于隐私数据，复制到公网服务扩大数据暴露面；需要处理增量同步、冲突合并、删除语义、多设备一致性与回写本机原生应用；对于“在 Mac 上写日历/提醒”这类原生副作用，最终仍要回到 Mac 执行。范围与隐私代价远超当前目标，不选。

## 决定

1. **只代理四个工具。** 云端只暴露 `macos_calendar`、`macos_reminders`、`mac_vault_search`、`mac_vault_read` 四个代理；不代理任意 shell、任意文件读写或任意 AppleScript。云端不注册真实原生实现，也不把云端本地执行失败当成“本机结果”。
2. **真实执行留在 Mac。** 由 Mac 上独立运行的 `pocketagent node --connect` 进程动态加载真实配置、权限、`VaultManager`、本地工具与审计，经出站 SSE 接收调用；只在 `getNodeLocalTools("darwin")` 返回真实实现。需要新能力时先扩展白名单与本地实现，而不是给节点加远程执行入口。
3. **鉴权与凭据边界。** 节点路由复用云端 API 的 `POCKETAGENT_TOKEN`，但只接受完全匹配的 `Authorization: Bearer` 请求头，不接受 URL 查询串口令；未配置口令时返回 503 `NODE_AUTH_NOT_CONFIGURED` 而不是开放节点通道；错误口令/缺失返回 401 `NODE_UNAUTHORIZED`。Mac 连接地址只允许 HTTPS（回环 HTTP 例外），拒绝内嵌凭据、查询串、fragment；`--token` 的帮助文案明确提示口令会进入进程参数并推荐环境变量或 `--token-file`（当前实现没有额外的运行时警告或文件权限强制检查）。状态、错误与日志不回显口令，`redactNodeSecret()` 兜底替换。
4. **离线立即失败，不排队。** 无在线节点或节点无该工具时 `invoke()` 立即抛 `NodeOfflineError`，代理返回固定文案 `Mac 本地节点当前离线/合盖，请开盖后再读取本机文件`；不等待、不重试、不排队、不回退云端执行。节点调用途中断线、重连或服务关闭时，挂起调用同样立即以离线错误结束；单次调用默认 60s 超时。默认 `maxNodes=128`、`maxPendingCalls=256`，超出注册容量/挂起上限分别返回 503/429，离线节点记录在注册需要时被淘汰。
5. **有界重连与结果幂等。** 连接器以 500ms 起步、×2 递增、封顶 30s、约 ±20% 抖动（且夹到不超过 30s）的退避重连；只有稳定在线 ≥5s 的连接才清零失败计数；注册/下行流 400/401/403 视为不可恢复，旧 `nodeId` 404 时清理身份重新注册。Mac 对已完成 `callId` 保留 1024 条内存缓存，重复派发只重放结果不重复执行；相同 `callId` 在途帧忽略。注册响应只含 `nodeId` 与心跳间隔，不返回口令。
6. **本地权限不因来自云端而放宽。** 节点执行前必须得到真实 `PermissionManager` 的显式 `allow`；缺失/畸形/异常结果按拒绝；`macos_calendar`/`macos_reminders` 默认 `ask`（交互 TTY 才逐次询问，非 TTY 拒绝），`mac_vault_search`/`mac_vault_read` 默认 `allow` 但只能读取挂载根内文件，拒绝 `..`/越界绝对路径/符号链接逃逸，且这两个工具本身不提供写入；搜索有词元/数量/深度上限并跳过依赖与隐藏缓存目录。云端只拿回脱敏并截断的文本结果，不获得 Mac 本地执行入口。
7. **明确不承诺的语义。** 不承诺跨重启恰好一次、不承诺离线补发、不承诺 Mac 常驻；结果缓存仅在内存，Mac 重启、缓存淘汰或执行后进程被强杀时同一 `callId` 可能重放或丢失。云端在结果未到达时按超时或离线处理，不假装成功。

## 后果

### 正面与获得的能力

- **安全边界清晰。** 云端即使失陷，攻击面是四个受限代理而非 Mac 的 shell/文件系统；真实原生写入仍受 Mac 本机权限、审批与审计约束，凭据留在本机与客户端侧。
- **可部署性好。** 家用 Mac 无需公网 IP、端口映射或路由器配置；连接器与云端都只依赖 Node 内置 `fetch`/HTTP/SSE，零第三方依赖，符合极简依赖红线。
- **失败可解释。** 离线时用户立即看到“Mac 当前离线/合盖”的原因，而不是对话卡住；云端其他能力（聊天、记忆、待办、日程、联网搜索）不受影响。
- **可验证的本地契约。** 同进程真实回环 HTTP 能验证鉴权、注册、SSE 派发、结果回传、权限与知识库沙箱、超时、重连与重复调用，不依赖真实云端；测试中的原生工具替身也明确了“协议与本地权限可测、真实系统调用不可由替身证明”的界限。
- **后续扩展有路径。** 新工具或更细粒度的节点权限可沿同一白名单/代理/本地执行结构演进；真实环境问题可登记为独立 Incident/Verification。

### 负面、成本与残余风险

- **Mac 离线即不可用。** 合盖、休眠、断网、退出应用、系统升级都会让四个本机工具不可用；没有离线队列，用户必须等 Mac 在线后重新发起。离线固定提示是用户可见的产品行为，不是可绕过的兜底。
- **长连接与休眠的复杂性。** 出站 SSE 经 Cloudflare/家庭网络/容器时可能被缓冲或中断；连接器有退避与心跳，但 Mac 睡眠唤醒后的连接恢复、NAT 超时、代理缓冲实际行为未验收；`restart`/Docker 休眠也不保证云端常驻（P20 边界）。
- **不保证跨重启恰好一次。** 结果缓存只在 Mac 内存中（1024 条，FIFO 淘汰）；同一 `callId` 跨重启可能重复执行本地写入；服务端挂起调用在断线时直接失败，Mac 端是否已产生副作用需用户核对。`macos_*` 写入是真实系统副作用，无法自动回滚。
- **凭据暴露面仍存在。** `--token` 在 argv 可见；`--token-file` 不强制权限；启动日志含访问口令登录链接；`tunnel.log` 是原始 stderr；`POCKETAGENT_TOKEN`/Cloudflare Token 的环境文件字符限制可能造成重启后不一致。这些已写进 SPEC 与部署注意事项，但没有从根上消除。
- **证据等级有限。** 当前只有同进程真实回环 HTTP 自动化与注入替身；真实跨公网 NAT、Cloudflare 隧道、Docker 容器重启后重连、家用 Mac 休眠/唤醒、真实 `osascript` 的 TCC 授权与写入均未验收。真实环境若观察到连接频繁断开、`/ready` 语义差异、`osascript` 权限弹窗导致超时、或容器网络无法出站，都会推翻“回环通过即可靠”的推断。
- **能力范围窄。** 只覆盖四个工具；任意 Mac 文件/命令仍不能在云端使用；需要更多本机能力时要改白名单与本地实现，而不是配置放开。也不提供多节点按地理/能力选路的策略、节点间协作或跨节点事务。

## 落地状态、迁移与复审触发条件

- **已落地范围。** `src/node-bridge.ts` 实现 `NodeBridgeHub`、`NodeConnector`、`parseNodeCliArgs`、退避/脱敏/URL 归一与错误类型；`src/tools.ts` 提供四个代理与 `getNodeLocalTools`；`src/server.ts` 增加 `/nodes*` 路由与统一关闭；`src/serve.ts` 创建 hub、注册代理并传给 `startServer`；`src/cli.ts` 暴露 `pocketagent node` 子命令；`src/config.ts` 的默认权限保持 `macos_*` 为 `ask`、`mac_vault_*` 为 `allow`；`src/vaults.ts` 与 `src/macos-tools.ts` 提供本地沙箱与 `osascript` 实现。
- **迁移与回滚。** 该能力是加法式扩展：不配置 Mac 节点时云端四个代理始终返回离线提示，不影响原有单机/云端能力；停用节点只需不启动 `pocketagent node --connect`，或让云端不配置 `POCKETAGENT_TOKEN`（节点通道随之禁用，但会使全部 API 失去鉴权，公网不可接受，仅作隔离回滚说明）。没有需要迁移的历史数据格式；若未来引入节点持久身份/结果日志，需要新的格式与兼容方案。
- **复审触发条件。** 出现以下任一情况应新增 ADR 或重新评估本决定：(1) 需要把节点能力扩展到任意命令/文件或共享 Mac 数据到云端（备选 B/E 的收益/风险重新权衡）；(2) 真实环境验收发现长连接不可靠、需要离线排队或跨重启恰好一次（可能引入持久队列/幂等键与新的成本）；(3) 多用户或多节点成为目标（当前单口令共享鉴权与内存 hub 不足，需按节点/用户鉴权与选路）；(4) 引入更强的传输/身份（mTLS、短期令牌、入站服务替代出站）或托管的隧道/代理；(5) 权限模型或知识库沙箱语义改变（如允许写知识库、跨挂载根访问）。
- **当前未完成。** 真实环境验收未执行（[IDEA-0002](../issues/ideas/IDEA-0002-real-environment-acceptance-p20-p21.md)）；节点侧真实 `osascript`、系统 TCC、休眠唤醒与 Docker/Cloudflare 跨公网断线重连仍是 `inbox` 的待验证问题，不是已接受风险之外的口头保证。

## 证据与验证边界

- **源码：** [`src/node-bridge.ts`](../../src/node-bridge.ts)（`OFFLINE_NODE_MESSAGE`、`DEFAULT_NODE_CALL_TIMEOUT_MS`、`DEFAULT_NODE_RECONNECT`、`NodeBridgeHub`、`NodeConnector`、`parseNodeCliArgs`、`redactNodeSecret`、`normalizeNodeConnectUrl`）、[`src/tools.ts`](../../src/tools.ts)（`createRemoteNodeTools`、`getNodeLocalTools`、`MAC_VAULT_TOOLS`）、[`src/server.ts`](../../src/server.ts)（`/nodes*` 路由与鉴权）、[`src/serve.ts`](../../src/serve.ts)（hub/代理注册与关闭）、[`src/cli.ts`](../../src/cli.ts)（`node` 子命令分发）、[`src/permissions.ts`](../../src/permissions.ts)、[`src/vaults.ts`](../../src/vaults.ts)、[`src/macos-tools.ts`](../../src/macos-tools.ts)、[`src/config.ts`](../../src/config.ts)。
- **测试：** [`test/node-bridge-p21.test.ts`](../../test/node-bridge-p21.test.ts)（回环 HTTP 协议、权限与知识库沙箱、离线/超时/重连/幂等）、[`test/node-bridge-cli-p21.test.ts`](../../test/node-bridge-cli-p21.test.ts)（CLI/URL/退避/脱敏纯函数）、[`test/tunnel-p20.test.ts`](../../test/tunnel-p20.test.ts) 与 [`test/server-p20.test.ts`](../../test/server-p20.test.ts)（隧道/配置边界，作为节点运行前提的关联证据）。
- **验证范围与局限：** 上述测试是迁移前已存在的自动化测试定义；本轮迁移运行了全量 `pnpm test`（含 `test/node-bridge-p21.test.ts`、`test/node-bridge-cli-p21.test.ts`，见 [VER-0002](../issues/verifications/VER-0002-spec-model-migration-and-regression.md)）；迁移前 `docs/ROADMAP.md`/`docs/IMPLEMENTATION.md` 记录的回环测试通过数字仍属于历史证据，汇总于 [VER-0003](../issues/verifications/VER-0003-historical-phase-acceptance-and-gaps.md)。这些测试证明源码协议、真实回环 HTTP、真实权限/知识库沙箱与降级路径；不证明真实跨公网、Cloudflare、Docker、Mac 休眠唤醒或真实 `osascript`。本 ADR 不能作为现状全部正确或生产就绪的证明；行为细节以 [SPEC-0006](../specs/SPEC-0006-tunnel-docker-and-cloud-node.md) 与源码为准。

## 取代关系

无。本记录不取代任何既有 ADR；若未来改变云端/本机职责划分、节点鉴权或投递保证，新建 ADR 并回填取代链。
