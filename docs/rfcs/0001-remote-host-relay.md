# RFC 0001 · Remote Host Uplink & Dual-Path SSH-over-Relay (v2.3)

| Field | Value |
| --- | --- |
| Status | Draft (v2.3 · Production-Maturity & SRE Hardened Blueprint) |
| Authors | ELO Contributors |
| Discussion | Pending PR (4-round architecture review completed) |
| Final Comment Period closes | TBD |
| Decision | Ready for M0–M3 Implementation (4-Round Audit: Codex ×3 + Claude ×2 + Fable 5.2 xhigh) |

## Summary

本提案为 ELO（Moshi Hub）引入**远端主机加密出站中继（Remote Host Uplink）与直连/中继双路径自动切换能力**。

历经四轮独立源码审计与实测压力测试，本方案（v2.3）在完整保留 v2.2 五项架构减法的前提下，补齐了**备份与灾难恢复、异常半失败自愈、弱网超时预算与重连防踩踏、多机并发归属与特殊企业网络边界**八项核心生产契约（C1–C8）：

1. **Phase 1 聚焦 `SSH-over-Relay` 与「已有 SSH 主机一键开启中继」**：代理异常、VPN 断连或跨网切换时，自动切走 443/WSS 加密中继；100% 复用现有 `RemoteDaemonInstaller`、`DaemonManager`、Node/Rust 双引擎仲裁、`/tmp` 短路径、`tokenPath` 与 `BridgeSpec`。
2. **独立静态 Rust 二进制 `elo-uplink`（两端复用）**：保持 `moshi-daemon` 纯同步零网络依赖；远端 Linux（musl 静态 x64/arm64）跑 `elo-uplink serve`，桌面端 macOS（随 App 签名公证）跑 `elo-uplink daemon / proxy`，由 Electron Main 与 Rust `elo-core` 统一复用。
3. **五项极简内核 + 八项生产契约（C1–C8）**：
   - **极简内核**：私有单 Space + 纯 Go SQLite；类 `authorized_keys` 仅经 SSH 管理白名单；1 条 SSH 连接 = 1 个 Relay Pair = 1 个 Noise IK 会话（无 StreamMux v2）；直连零改动、Uplink 叠加前缀参数；`hosts.json` v1 零改动、Electron Main 单写 `host-uplinks.json`。
   - **生产成熟度补强（C1–C8）**：统一实例/主机/客户端归属与克隆冲突隔离（C1）、绑定代次与资源句柄闭环（C2）、9 阶段可恢复一键开启状态机（C3）、四类删除/撤销分离与持久操作日志（C4）、SQLite/证书/Mac 换机/Space Key 灾备手册（C5）、弱网统一截止时间/保护健康连接/全随机退避（C6）、中继真实内存预算/半关闭排空/连接容量重算（C7）、可重复归档 `installId` 与服务健康/版本回滚/企业 CA 支持（C8）。

## Motivation

当前 ELO 对远端主机的所有能力依赖**桌面端向内网主机发起入站 SSH 连接**，且仓库内存在 Electron（`KeychainSshRunner`、`terminal/command.ts`、`mobile-preview.ts`、`SshPortForwardManager.ts`、`EmbeddedCodeServerManager.ts`、`ControlServer.ts`）与 Rust `elo-core`（`crates/elo-core-infra/src/runner.rs`、`host_store.rs`）两套独立执行链路。

真实痛点：内网开发机通常仅放行出站 443，本地代理异常或公司 VPN 断连时全部入站 SSH 中断；现有 `services/moshi-relay` 仅面向 Mac ↔ iPhone，依赖静态 YAML、单向 Noise NK 与固定小容量限流，无法直接承载多主机长期稳定中继。

## Goals and Non-Goals

### Goals (Phase 1)
- **G1（全入口双路径可达）**：同一主机无缝支持直连 SSH 与 Uplink 中继，统一覆盖 Electron 与 Rust `elo-core` 受控 SSH 入口，且主机身份编辑绝不发生业务缓存串机。
- **G2（可恢复的一键开启与能力透明）**：已有 SSH 主机点击「开启中继备份」即可断点续跑、幂等收敛到唯一有效安装，并逐项汇报 SSH/命令/终端/Socket 转发/预览能力可用性。
- **G3（端到端零信任）**：1:1 **Noise IK（加密 flags）+ `Ready` 密钥确认**；远端本地 `authorized_clients.json` 为唯一授权权威且仅经 SSH 修改；中继平台被完全攻破时无法解密流量或登入主机。
- **G4（零破坏与可重复构建）**：`hosts.json` v1 零改动；纯 JS 按 `(name, version, source)` 解析 `Cargo.lock` v4 闭包并固定 daemon 归档时间基线，确保相同 `appVersion` 下仅修改 Uplink 提交不改变 `moshi-daemon` `installId`；v1 移动端中继 100% 兼容。
- **G5（生产级可靠性与灾备）**：具备完整的平台 SQLite/证书备份恢复、Mac 换机恢复、Space Key 紧急止损、弱网高丢包有界收敛、重连防惊群与远端升级自动回滚能力。

### Non-Goals (Phase 1，延后或独立拆分)
- 不含多租户 OAuth、Ed25519 签名策略链、无 SSH 盲装（流程 B）与无 `sshd` 原生 daemon/RPC（Phase 2 独立评审）。
- 不含 `elo serve` 独立网关走 Uplink、iPhone 直连 Linux（独立 RFC）、Tailscale 导入（独立 M0 PR）。
- 不含 Redis / 跨节点多活热迁 / UDP 打洞 P2P / 任意内网 `host:port` 转发；不含 NTLM/Kerberos 企业代理自动兼容与 macOS/Windows 远端主机（但通过 4 个平台抽象接口预留扩展性）。

## Design

### 1. 总体拓扑、归属模型与跨平台边界（契约 C1 & C8）

```mermaid
flowchart LR
    subgraph Host["内网 Linux 主机 (独立二进制 elo-uplink，每 UNIX 用户唯一安装实例)"]
        UL["elo-uplink serve (版本目录+自动回滚 / systemd+Linger / setsid回退)\n出站 HTTPS+WSS 443 (CONNECT/SOCKS5/Basic认证/显式CA)\n1:1 Noise IK 加密字节流\n本地权威 ~/.config/elo-uplink/authorized_clients.json (跨进程文件锁)"]
        SSHD["本机 sshd (127.0.0.1:<ssh_port>)"]
        MD["既有 Node/Rust moshi-daemon 或 tmux\n(由 SSH 按既有流程管理，零改动)"]
        UL -->|"白名单唯一目标:\n127.0.0.1:<ssh_port>"| SSHD
        SSHD --- MD
    end

    subgraph Platform["平台部署: moshi-relay v2 (单活 Go 单二进制 + 纯 Go SQLite + 在线备份)"]
        API["Control API (HTTPS)\nSpace / Clients / Hosts(staging→active) / JoinTokens"]
        HUB["WS Hub & Splicer\n分层限流 + 真实容量背压 + 半关闭排空 + 维护排空"]
        API --- HUB
    end

    subgraph Desktop["Mac 桌面端 (直连保持零改动；Uplink 走统一 Rust Helper)"]
        MAIN["Electron Main\n唯一写入 host-uplinks.json (含 HostBinding 代次与操作日志)\n向 helper 推送 PAC 与代理凭据解析结果"]
        DAEMON["elo-uplink daemon (按 RuntimeProfile 隔离，主动健康检查)\n维护事件流、弱网路由状态机与 UplinkLease"]
        PROXY["elo-uplink proxy (纯透明 stdio↔UnixSocket Helper)"]
        EM["Electron SSH & 业务缓存 (ResourceHandle 绑定代次)"]
        RC["Rust elo-core (elo-core-infra/runner.rs)"]
        MAIN --> DAEMON
        EM -->|"仅 uplink 叠加前缀参数"| PROXY
        RC -->|"仅 uplink 叠加前缀参数"| PROXY
        PROXY --> DAEMON
    end

    UL <==>|"Outbound WSS 443"| HUB
    DAEMON <==>|"Outbound WSS 443"| HUB
    DAEMON <-->|"Control HTTPS/WSS"| API
```

#### 1.1 实例、身份与克隆归属规则（C1 — 解决多 Mac / 多 Profile / VM 克隆冲突）
| 资源 | 唯一归属与并发规则 |
| --- | --- |
| 远端 `elo-uplink` 安装实例 | **每台远端主机、每个 UNIX 用户唯一 1 个实例**（`~/.moshi/uplink/` 与 `elo-uplink.service`） |
| `host_id` & `identity.key` | 属于该远端安装实例；正式版与 Dev 版、Mac A 与 Mac B **共享同一远端实例与 `host_id`** |
| `client_id` & X25519 私钥 | 属于每台 Mac 的每个 `RuntimeProfile`（各自独立存系统 Keychain） |
| `authorized_clients.json` | 同远端实例共享；一切读写（`init`/`authorize`/`revoke`/`upgrade`）强制获取同一把跨进程文件锁 `~/.config/elo-uplink/.lock`（参照 `remote-daemon-installer.ts:456-485`） |
| Relay & Space 绑定 | Phase 1 每个远端安装实例只绑定 1 个 Relay + Space；若 `inspect` 发现已绑定其他 Space，拒绝静默覆盖并提示冲突 |
| 版本控制 | 多客户端共享远端实例，**禁止旧版客户端自动降级远端二进制**；采用版本化目录 `~/.moshi/uplink/versions/<ver>/` + 符号链接 `current` + `previous` |

- **远端磁盘快照克隆检测**：
  - 每次 `elo-uplink serve` 启动生成随机 `boot_instance_id`，随控制信道上报；
  - 当中继检测到同一个 `host_id` 在短时间内被**两个不同 `boot_instance_id`** 交替接管（或同时存在活跃心跳）时，中继将主机标记为 **`identity_conflict`**，暂停自动建连并向桌面端推送明确告警，引导用户在克隆机执行 `elo-uplink reset-identity` 重新注册（同时诚实声明客观边界：完全相同且绝不同时在线的离线克隆无法仅靠密钥自动区分，须在制作镜像时清理 `~/.config/elo-uplink/`）。

#### 1.2 可重复构建与 `installId` 隔离（C8 — 修复归档时间戳漂移）
- **纯 JS 解析 `Cargo.lock` v4 依赖闭包**：修改 `scripts/remote-daemon/daemon-build-inputs.mjs`，按 **`(name, version, source)`** 精确解析 `moshi-daemon` 的传递依赖闭包（不调用 `cargo metadata`，不支持的 lockfile 版本显式报错），将 Rust daemon 的 `sourceHash` 与 `crates/elo-uplink`、`crates/elo-relay-transport` 完全隔离。
- **稳定归档时间戳**：修正 `build-remote-daemon.mjs` 与 `build-in-container.sh` 默认取最新 Git 提交时间作为 `SOURCE_DATE_EPOCH` 的问题，改为取**仅触及对应 daemon 构建输入集合的最新提交时间**（或固定确定性时间戳），保证相同 `appVersion` 下跨不同 Uplink 提交的真实构建产出完全一致的 Rust/Node `installId`（配套正反双回归测试：改 Uplink 不变 ID，改 daemon 真实依赖必变 ID）。
- **跨平台接口预留**：Phase 1 仅交付 macOS 桌面 + Linux x64/arm64 远端（注：当前 `remote-daemon-installer.ts:364-389` 显式拒绝 Darwin 远端，macOS 远端机需留待后续同步适配安装器与 `launchd`），代码层提前抽离 `RemoteServiceManager`、`LocalCredentialStore`、`LocalIPCTransport`、`SshInvocationBuilder` 四类接口，避免未来扩展 Linux/Windows 桌面或 macOS 远端时返工。

---

### 2. 中继平台服务升级（`services/moshi-relay` v2 · 契约 C5 & C7）

#### 2.1 容量重算、预算记账、半关闭与滚动维护（修复 P1-5 / P1-8）
1. **TLS 与反向代理**：
   - `tls.mode: behind-proxy` 且启用 `uplink:` 时强制 `trusted_proxy_cidrs` 非空；纯 v1 模式保持现有 `moshi-relay.example.yaml` 兼容。
   - `limitListener` 信任代理集改为 `atomic.Pointer` 随 `SIGHUP` `reload()` 热更新。
2. **连接容量与分级限流（适配 1:1 架构与同 NAT 50 台主机）**：
   - 1:1 架构连接数估算：`主机控制 + 客户端事件 + 2 × 活跃 Pair + 挂起 + v1`，50 主机 + 250 Pair 即达 ~600 TCP 连接；因此启用 `uplink:` 时将默认 **`max_tcp_conns` 提升至 `2048`**（v1 默认仍为 512），且**为控制连接、事件连接与既有 v1 业务独立预留配额**，防止数据 pair 耗尽导致控制信道或旧移动端失联。
   - **自签名直连部署的同 NAT 出口问题**：TCP 层 `perIP` 仅作为防洪硬上限（启用 `uplink:` 时默认放宽至 `256` 或可配置），真正的细粒度限流在 HTTP/WS 层分四桶执行：未认证按真实 IP 限流；已认证按 `host_id` / `client_id` / `space_id` 分别限制控制重连频率、数据建连速率与活跃 pair 数（默认每主机/客户端 64 pairs）。
   - **防重连惊群（Thundering Herd）**：中继过载返回 `429` + `Retry-After`；所有主机与客户端统一实施**全随机抖动指数退避**（`Full Jitter: rand(0, min(30s, 500ms * 2^n))`）；遇到 `401/403/revoked` 永久错误立即停止重连并上报明确故障态。
3. **真实内存预算、写超时与半关闭修正（修复 P1-5 数学矛盾）**：
   - **保持真实分配容量记账（绝不退还仍占用的 4096B 缓冲区）**：保持 `splice.go` 按实际分配容量扣减预算，且同时受限于**队列槽位上限（`max(64, PairBytes/4096 + 1)`）与字节预算**；入队严格维持在 `hub.mu` 内非阻塞（零预算泄漏），背压发生在锁外的 `readPacket`；
   - **统一写超时与预算等待**：对 v2 pair 将 `splice.go:291` 的写超时与 `budgetWait` 统一调宽至 **`20s`**（匹配上层 SSH 保活节奏，消除 5s 写超时先于 15s 预算等待踢断连接的问题）；
   - **真正支持全双工半关闭排空**：v2 splice 不沿用 v1 `hub.go:565`“任一读端关闭即强杀整条 pair”的行为，而是收到一端 `Fin` 或 WS Close 后继续排空另一方向在途队列（有界超时 5s），确保最后一段 SSH 数据完整送达。
4. **单活维护与优雅停机**：Phase 1 明确采用**单活中继实例**；收到 `SIGTERM` 滚动发布/重启时，立即停止接收新 `/ws/v2/dial`（返回 `503 + Retry-After`），给现有活跃 pair 最多 `15s` 优雅排空后再关闭，客户端与主机经全随机退避平滑恢复。

#### 2.2 纯 Go SQLite、事务与灾难恢复（DR · 契约 C5）
- 采用 `modernc.org/sqlite` 维持 `CGO_ENABLED=0`，通过 DSN 强制每连接启用：
  `file:<path>?_pragma=foreign_keys(1)&_pragma=journal_mode(WAL)&_pragma=busy_timeout(5000)&_txlock=immediate`
- 严禁持有 `hub.mu` 访问 SQLite；事务提交成功后再发布 Hub 状态。
- **表结构与暂存态（支持半初始化清理）**：
  - `spaces`、`clients`、`join_tokens` 同 v2.2（`clients.noise_pub_key` 与 `hosts.noise_pub_key` 使用 `WHERE revoked_at IS NULL` 部分唯一索引）；
  - `hosts` 新增 **`status TEXT NOT NULL CHECK(status IN ('staging', 'active', 'revoked'))`** 与 `activated_at`：注册接口先创建 `staging` 记录，待主机控制连接首次上线认证后自动跃迁为 `active`；超过 24 小时未激活的 `staging` 孤儿记录由后台定时 GC 清理。
- **平台备份与灾难恢复契约（Phase 1 目标参考：RPO ≤ 1h，有备份时 RTO ≤ 30min）**：
  1. **备份范围与方法**：严禁直接 `cp` 运行中的 WAL `.db` 文件；内置 `moshi-relay backup --out <dir>` 子命令调用 SQLite 在线备份 API（`VACUUM INTO` / Online Backup）输出一致性快照，并**打包备份 `moshi-relay.yaml`、稳定实例标记文件 `instance.meta` 与 `tls.cert_dir`（自签证书代次）**。
  2. **防静默空库**：首次 `init-space` 时写入持久标记 `instance.meta`；后续启动若发现配置了已有实例但 SQLite 文件缺失或 `PRAGMA integrity_check` / `foreign_key_check` 失败，**严禁静默初始化空 Space**，直接拒绝进入 v2 就绪态并返回 `503 relay_storage_unavailable`（客户端区分“平台故障”与“身份被吊销”，绝不误清本地绑定）。
  3. **恢复与迁机**：有备份时恢复数据库 + 证书代次 + 域名/IP，启动前跑完整性与外键校验，核对备份时间点之后发生的撤销记录（重新执行 `DELETE`），再开放流量；无备份时明确走重新初始化与重新绑定流程。
- **Space Key 常规轮换与紧急止损（修复 P1-3）**：
  - 提供独立服务端 CLI（不依赖任何在线 Mac）：
    - `moshi-relay space rotate-key --grace 24h`（常规轮换，旧 Key 在过渡期内可用）；
    - `moshi-relay space emergency-lockdown`（紧急止损：立即作废旧 Key 过渡期、暂停 `/api/v2/clients/enroll`、清零所有未消费 `join_tokens`、导出受影响时段内新注册的 `clients`/`hosts` 清单供运维逐条核对吊销）。

#### 2.3 v2 控制面与数据面接口（含客户端事件心跳与重同步）
- 保留 v2.2 的极简 API（`clients/enroll`、`join-tokens`、`hosts/register`、`GET hosts/clients`、`DELETE hosts/clients`、`/ws/v2/host/control`、`/ws/v2/client/events`、`/ws/v2/dial`、`/ws/v2/accept`）；
- **补齐健康与防半开检测**：
  - `/ws/v2/client/events` 增加 `15s/35s` WebSocket Ping/Pong 心跳与递增 `snapshot_seq`，断线重连后强制下发全量 `hosts_snapshot(snapshot_seq)`；
  - `/ws/v2/host/control` 携带 `boot_instance_id`，支持冲突检测与 `staging → active` 激活；
  - 公开轻量只读健康检查 `GET /healthz`（检查 DB 只读探活，不暴露敏感信息）。

---

### 3. 端到端加密与类 `authorized_keys` 授权模型

#### 3.1 1:1 加密隧道协议（Noise IK + 密钥确认）
- 协议：`Noise_IK_25519_ChaChaPoly_SHA256`，Prologue = `"elo-uplink-e2ee/2\0{space_id}\0{host_id}"`。
- 握手（flags 置于加密载荷内防篡改）：Msg 1 携带加密 `[offered_flags: u8][reserved: 3B]`，Host 核验 `~/.config/elo-uplink/authorized_clients.json` 后回复 Msg 2 `[selected_flags: u8][reserved: 3B]`。
- 传输帧（首字节类型，单帧 `<= 65_500B`）：
  - `0x01 Ready`（32B `handshake_hash`）→ Host 复验 `handshake_hash` 与白名单并连 `127.0.0.1:<ssh_loopback_port>`（遵循剩余端到端截止时间，独立上限 `10s`）→ 回 `0x02 ReadyAck(ok, err_code)`；
  - `0x03 Data`（双向透明 SSH 字节流）；
  - `0x04 Fin`（触发对端 `shutdown(Write)` 与半关闭排空）；
  - `0x05 Keepalive`（每 `20s` 空闲探测，防中间 NAT/代理静默杀掉长时无数据的 TCP 半开数据连接）。

#### 3.2 可恢复的 9 阶段一键开启状态机（C3 — 彻底消除半失败孤儿）
UI 保持「一键开启」，内部持久化 `operationId` 与阶段状态（存入 `host-uplinks.json` 的 `operations` 区），任意阶段断连后**再次点击即可幂等续接**：

```text
Preflight ──► Staged ──► IdentityPersisted ──► Registered ──► Authorized
                                                                  │
Committed ◄── SSHVerified ◄── ControlOnline ◄── ServiceStarted ◄──┘
```

1. **Preflight**：展示并确认 SSH 指纹；执行远端 `elo-uplink inspect`（读已有实例、`host_id`、版本、是否已绑定其他 Space、`$HOME` 剩余空间、`$HOME` 可执行性、CA 证书可用性、远端出口代理环境与 `Linger` 状态）；若已有同 Space 有效实例则直接跳至 `Authorized` 仅追加本机公钥（彻底解决多 Mac 并发重复注册！）。
2. **Staged**：若缺失或版本更旧，原子上传静态 `elo-uplink` 到 `~/.moshi/uplink/versions/<ver>/` 并校验 SHA-256（旧版不降级新版）。
3. **IdentityPersisted**：在远端文件锁内生成并**先持久化** `identity.key` 与 `host_secret`（早于任何平台请求）。
4. **Registered**：通过远端出站代理与证书配置（支持自签中继指纹/显式 CA 文件，经 SSH stdin 传入）向平台注册为 `staging`；若 `join_token` 过期则由 Mac 自动续签新票据继续绑定同一 `noise_pub_key`。
5. **Authorized**：锁内将本机 `client_pub` 原子合入 `authorized_clients.json`。
6. **ServiceStarted**：写入/更新 `elo-uplink.service`（`KillMode=process`、`Restart=always`、`RestartSec=2`、`StartLimitIntervalSec=0` 避免瞬时重启超频锁死、通过 `EnvironmentFile` 持久化所需出站代理与 CA 环境变量）并验证 readiness；无 systemd 时回退 `setsid/nohup` 并标“非常驻”。
7. **ControlOnline**：等待平台事件流确认该 `host_id` 跃迁为 `active` 且在线。
8. **SSHVerified**：**实际经 Uplink 通道执行一次端到端探测**，并输出逐项能力诊断：
   - 控制在线 / SSH 登录 / 远程命令执行（检 `ForceCommand`）/ 交互终端 / Daemon Socket 转发（检 `AllowStreamLocalForwarding` 与 bridge 回退）/ 网页预览与端口转发（检 `AllowTcpForwarding`）/ Autopilot 反向转发；部分受限时仅降级对应能力并清晰提示，不将整机判死。
9. **Committed**：Electron Main 原子写入 `HostBinding` 到 `host-uplinks.json`，标记完成。

#### 3.3 四类删除/撤销语义分离（C4 — 禁止误踢其他 Mac）
| 用户操作 | 精确行为 |
| --- | --- |
| **1. 从本机移除主机** | 仅移除当前 Profile 的本地绑定与 `hosts.json` 记录，**不调用平台 `DELETE /hosts`**，绝不影响其他 Mac |
| **2. 取消本设备中继授权** | 经 SSH 执行 `elo-uplink revoke <this_client_pub>` 并解绑本机，其他设备保持可用 |
| **3. 撤销丢失的 Mac** | 平台 `DELETE /api/v2/clients/{lostClientId}` 立即断网 + 逐台已绑定主机记录待办任务，经任一诚实设备 SSH 清理远端 `authorized_clients.json` |
| **4. 彻底退役远端主机** | 需二次显式确认（警告将影响同 Space 所有设备）→ 停服卸载 + 平台 `DELETE /api/v2/hosts/{hostId}` |

- **持久操作日志（替代 `pendingRevoke?: boolean`）**：先于本地主机删除落盘 `PendingUplinkOp { opId, opType, relayUrl, spaceId, targetId, bindingRevision, status, retryCount, lastError }`，仅作用于匹配的 `bindingRevision`，防止旧补撤任务误删重新绑定后的新主机。

---

### 4. 独立二进制 `elo-uplink` 的构建、企业出口与服务治理（C8）

#### 4.1 远端 `elo-uplink serve`（补齐企业 CA / 代理 / 升级回滚）
- **Linux musl 交叉构建**：在 `scripts/uplink/` 容器中显式配置 musl C 交叉链（用于 `ring`）或纯 Rust crypto provider，并在 `.github/workflows/ci.yml` 增加 `elo-uplink` 双架构 musl 检查。
- **企业出口与根证书（修复高危 P1）**：
  - `elo-uplink serve` 的**首次 HTTPS 注册与常驻 WSS 拨号**统一经过同一出站传输层，支持 HTTP `CONNECT`（含 **Basic 代理认证**与 `407` 明确报错）、`SOCKS5`（远端 DNS 解析）及 `NO_PROXY`；明确 NTLM/Kerberos 不在 Phase 1 自动支持范围；
  - **解决 musl 无内置系统 CA 问题**：同时支持 `rustls-native-certs` + 内置 `webpki-roots` 公共根回退 + 显式 `--ca-cert <path>`（支持企业 MITM 自签 CA）+ 自签名中继 SHA-256 指纹钉扎（经 `init` stdin 传入并持久化）；`Preflight` 阶段实测证书链可用性；
  - 将生效的代理与 CA 变量写入 `~/.config/elo-uplink/service.env` 并由 `systemd` `EnvironmentFile=` 加载，解决 systemd 不继承 SSH shell 环境变量的问题。
- **健康治理与版本回滚（拍板升级策略）**：
  - **Phase 1 采用手动触发升级**（不在仅剩 Uplink 通道时无人值守自动升级切断唯一退路）：升级将新二进制放入 `versions/<new>/`，启动验证就绪后再切换 `current` 软链；若新版本在 15 秒内崩溃或未能上线，自动切回 `previous` 并重启恢复。
  - `elo-uplink.service` 配置 `StartLimitIntervalSec=0`（避免 10 秒 5 次重启触发 systemd 永久停服）配合程序内部指数退避；捕获 OOM / 频繁崩溃态并在控制恢复后上报诊断摘要。

#### 4.2 桌面端 `elo-uplink daemon` & `elo-uplink proxy`
- **构建签名全量覆盖**：同步纳入 `package.json`、`scripts/release-mac.sh:74-79`、`.github/workflows/release.yml:196-202`、`scripts/build-local-rust-binaries.mjs:8`、`scripts/after-sign.cjs:62`、`scripts/after-pack.cjs:424`（缺失即 fail）、`scripts/audit-package` 与 `scripts/bench/memory-ledger.mjs`。
- **生命周期与健康检查**：按 `RuntimeProfile` 隔离 socket 与锁；主进程定期对 helper 执行轻量 RPC 心跳（不只查 PID），连续僵死超时自动回收重启，重启后递增 `helperEpoch` 作废旧租约并重新握手。
- **凭据存储与锁屏容错（Keychain）**：X25519 私钥与 `client_token` 统一存系统 Keychain（按 profile 隔离）；明确区分 **`CredentialLocked`（锁屏/暂不可读）**、**`CredentialMissing`（真丢失）** 与 **`InteractionRequired`** —— 后台 Bot/定时任务遇到 `CredentialLocked` 时暂停并去重排队，**绝不触发弹窗轰炸、绝不误判丢失重建身份、绝不重复执行结果未知任务**，解锁后平滑恢复。
- **桌面端代理联动**：Electron 主进程推送 `session.resolveProxy(relayUrl)` 候选列表、代理凭据（复用 `electron-proxy-credentials.ts` 边界）与「绕过系统代理」开关给 helper，由 helper 按序尝试并在失败时请求重评估。

---

### 5. 桌面端持久化、绑定代次、弱网预算与路由契约（C2 & C5 & C6）

#### 5.1 `host-uplinks.json` 完整性、备份与 Mac 换机恢复（C5）
- **`hosts.json` v1 零改动**；Electron Main 单写 `<userData>/host-uplinks.json`（`0600` 原子写），包含 `schemaVersion`、`revision`、内容校验和与上一份已验证副本 `host-uplinks.json.bak`，并配独立初始化标记，区分“首次使用”与“配置文件损坏/误删”。
- 文件损坏时回退 `.bak` 并告警，**绝不静默覆盖为空文件，也不把原 `uplink-only` 主机静默降级为直连**。
- **Mac 换机与恢复路径**：
  - Time Machine 恢复且 Keychain 完整：启动自检本地公私钥与绑定一致性后直接恢复；
  - 仅文件恢复但 Keychain 私钥丢失：标为 `需要重新授权`，禁止静默覆盖原身份；
  - 旧 Mac 仍在时迁移到新 Mac：新 Mac 注册新 `client_id` 后，提供「批量授权新设备」向导，由旧 Mac 通过现有 SSH（直连或隧道）逐台写入新公钥，单机失败隔离且支持断点续跑；
  - 首次开启中继时明确提示：若唯一授权 Mac 彻底丢失且无直连 SSH，需经其他可信管理通道登录远端恢复，建议提前授权第二台备用设备。

#### 5.2 绑定代次（`HostBinding`）与资源句柄（`ResourceHandle`）（C2 — 关闭 P0-1 缓存串机）
- 为每条绑定引入单调 **`bindingRevision`**，所有持有远端连接/资源的模块统一持有不可变 **`ResourceHandle { bindingId, bindingRevision, leaseId, resourceId }`** 并接入主机身份变更失效钩子：
  - `SshPortForwardManager.ts`（修复 `:114-122` 仅按 `hostId:remotePort` 缓存与 `:258-266` 误杀新转发的已复现缺陷）；
  - `EmbeddedCodeServerManager.ts`（修复 `:233-251` 仅按 `hostId` 复用旧编辑器）；
  - `AutopilotRuntime.ts`（修复 `:777-802` 仅按 `hostId` 缓存远端路径）；
  - `KeychainSshRunner`、`TerminalManager`、`mobile-preview.ts` 与 Rust `elo-core-infra/runner.rs`。
- **严格区分两类变更**：
  - **主机目标编辑**（`address`/`sshPort`/`username` 变化）：递增 `bindingRevision`，自动解绑旧中继并统一失效上述全部业务缓存（仅释放匹配旧 `ResourceHandle` 的资源）；
  - **普通直连/Uplink 切路**：不改变 `bindingRevision`，保持 `remote-daemon-hosts.ts` 的 `connectionKey` 不变，保护存量 daemon PTY 会话。

#### 5.3 直连零改动 + Uplink 前缀参数与统一弱网截止时间（C6 — 修复 P1-6）
- **直连路由**：Electron 与 Rust 既有直连路径与 `%C` `ControlPath` 保持零改动。
- **Uplink 路由**：从 `elo-uplink daemon` 租借不可变 `UplinkLease` 后，在既有 SSH 参数最前面叠加前缀参数（`SHELL=/bin/sh`）：
  1. `-o ProxyCommand='/escaped/elo-uplink' proxy --socket '/escaped/sock' --host '<uplinkHostId>' --deadline-ms <remaining>`
  2. `-o StrictHostKeyChecking=yes`
  3. `-o ControlPath=<short-path>`（12 位短哈希输入强制含 `profile + username + address + sshPort + uplinkHostId + bindingRevision + generation`；`mobile-preview` 统一复用 `ControlMaster` 降低 pair 消耗，显式不复用场景传 `ControlPath=none`）
  4. `-o ConnectTimeout=<uplinkConnectSec>`（按弱网端到端预算覆盖默认 10s，不再硬卡“恰好 3 个参数”而牺牲弱网可用性）
- **统一弱网端到端截止时间（修复 5s/8s/10s 级联超时）**：
  - 1:1 冷隧道建立耗时约 `5(a+b)` RTT（高延迟下可达 3–8s，加上 SSH 握手与丢包尾延迟容易撞穿现有 5s/8s/10s 超时）；
  - **分层预算**：
    - **Uplink 冷建连（建立 ControlMaster 或独立连接）总预算：`30s`（弱网可配至 `45s`）**，由 `dial/accept`（`15s`）、`Noise IK + Ready + loopback`（`10s`）与 SSH 握手共享剩余总截止时间；
    - **热 ControlMaster 上的小命令**：维持既有短超时（`12s/20s`）；
    - **远端能力发现（如 Rust Bot `codex --version` `5s` 与 `remote-daemon-endpoints.ts` `5s` 验证）**：先完成主连接建立，再在已连通 master 上独立计时执行能力探测，避免冷建连把可用 Agent 误标不可用；
    - **并发流控**：客户端按主机限制同时发起的新冷 SSH 建连数（默认 `≤ 4`），防止触碰远端 `sshd` `MaxStartups` 限流而被误判为网络不可达。
- **`ssh-askpass` 升级（兼容 `ProxyJump` 与 `/tmp noexec`）**：
  - Electron `src/main/hosts/ssh-askpass.ts` 返回 `{ env, dispose }`，变量名沿用 `MOSHI_EPHEMERAL_ASKPASS_SOCK`，修复 `mobile-preview.ts:31` 泄漏点；
  - 两侧 socket 在 `dispose()` 或 TTL（覆盖合法冷建连周期 `45s`，用完即释放）前允许有限次读取（`maxReads = 4`），保障 `ProxyJump` 多跳共享带口令私钥零回归；
  - Askpass helper 统一通过专用入口名/子命令调用随包 `moshi-daemon`（遵循 `crates/moshi-daemon/src/main.rs:5-15` 入口识别规范，不依赖 `/tmp` 生成可执行脚本以兼容 `/tmp noexec`，并移除 Rust `wiring.rs:145` 对 `python3` 的默认依赖）。

#### 5.4 保护健康连接的 `auto` 路由状态机（C6 — 修复 P1-7）
状态机：`Offline` / `ProbingDirect` / `DirectReady` / `ConnectingUplink` / `UplinkReady` / `Blocked`。
1. **绝不因新探测失败误杀健康旧 master**：
   - 新直连探测失败只影响**新请求**走 Uplink；已存活且仍有正常响应的旧直连 master 继续承载原有工作（避免误杀 `agent-process.ts:104-131` 绑定的结构化 Agent）；
   - 仅当旧 master 自身**出现真实 I/O 失败/心跳超时**或已排空完毕时，才主动执行 `-O exit` 触发 `DaemonManager` 切换重连。
2. **直连探测与恢复防振荡**：
   - 禁用 `ssh -O check`；无凭据新建探测（`BatchMode=yes`、`ControlPath=none`、`PreferredAuthentications=none`、`StrictHostKeyChecking=yes`、`ConnectTimeout=3`，含 `ProxyJump` 时放宽至 `5s`；若跳板机需交互认证则标记为不可自动探测）；到达认证阶段返回 `Permission denied` 判可达，并发共享 Single-Flight；
   - 网络变化/合盖唤醒时递增 `networkEpoch`，取消过期探测、刷新代理配置并重新评估；
   - 切至 `UplinkReady` 后保持 60s 最小驻留期；从 Uplink 恢复到直连需连续 2 次探测成功，且已有 Uplink 长连接钉在原租约不强迁；
   - 对有副作用且执行结果未知的远程命令，断连后禁止自动重复执行。

---

### 6. 里程碑、弱网矩阵与生产上线门禁

| 阶段 | 核心交付 | 硬性验收门槛 |
| --- | --- | --- |
| **M0（独立 PR）** | 「从本机 Tailscale 导入主机」（只读 `tailscale status --json`） | 零影响运行时，可随时独立合入 |
| **M1（平台服务端：`services/moshi-relay` v2）** | 纯 Go SQLite（DSN 参数 + `staging/active` + `instance.meta`）、`moshi-relay backup` 在线备份与恢复检查、Space Key 常规轮换 + `emergency-lockdown` CLI、单活排空重启、反向代理/自签双模式分级限流（`max_tcp_conns=2048` + 预留控制/v1 配额）、真实容量记账 + 20s 写/预算超时 + 半关闭排空、事件流心跳/快照序号、`boot_instance_id` 克隆冲突检测 | DB 意外缺失拒绝静默建空库；在线备份/恢复/迁机/旧备份核对演练通过；常规与紧急 Space Key 轮换通过；50 台同 NAT 主机在自签与反代双模式下验收；重启后 50 主机+多客户端随机退避无自踩踏；64~1000 帧突发内存记账一致且半关闭末段数据零丢失；v1 跨语言回归无跳过通过 |
| **M2（`elo-uplink` + 构建隔离）** | 纯 JS 按 `(name,version,source)` 解析 `Cargo.lock` v4 + 稳定 `SOURCE_DATE_EPOCH`；`crates/elo-relay-transport`（1:1 Noise IK + `Ready/Data/Fin/Keepalive`）；`crates/elo-uplink`（Linux musl 交叉链 + 两端 CONNECT/Basic/SOCKS5 + native/webpki/显式 CA + `inspect`/`ensure` 文件锁 + `systemd` `StartLimitIntervalSec=0`/Linger/`setsid` 回退 + 版本目录自动回滚）；统一正式打包签名 CI | 相同 `appVersion` 跨不同 Git 提交时间真实构建 `installId` 零变化（改 daemon 依赖必变）；两台 Mac 并发初始化/授权收敛为唯一远端实例且不丢授权；Dev 不降级正式版；克隆冲突明确告警；9 阶段每步中断重试均能收敛；OOM/僵死/新版本崩溃自动回滚通过；musl 在系统 CA/企业 CA/缺 CA 环境实测通过 |
| **M3（桌面端集成 & 弱网验证）** | `HostBinding` + `ResourceHandle` 闭环（覆盖 `SshPortForwardManager`、`EmbeddedCodeServerManager`、`AutopilotRuntime`、Electron/Rust Runner）；Main 单写 `host-uplinks.json`（含 `.bak` 与 `PendingUplinkOp`）；四类删除/撤销分离；Keychain `CredentialLocked` 容错；`ssh-askpass` 升级（`maxReads=4` + `moshi-daemon` helper）；Uplink 4 项前缀参数 + 统一冷启动截止时间 + 保护健康 master 的 `auto` 状态机 + 逐项能力诊断 UI | 编辑 `host.id` 从 A 改 B 绝不命中 A 的端口/编辑器/路径且延迟释放不杀 B；旧 lease/helper 重启旧代次失效；`host-uplinks.json` 损坏/误删不丢策略；本机删除不踢其他 Mac；Keychain 锁屏后台 Bot 暂停不重放；唤醒/切网不误杀健康 master；下表弱网矩阵全项验收 |

#### 强制弱网与故障注入验收矩阵（M3 必须实测记录 P50/P95/P99）
| 仿真环境 | RTT | 丢包 | 必过验收底线 |
| --- | ---: | ---: | --- |
| 正常企业网 | 30–80ms | 0% | 基准开销、热复用延迟 |
| 跨区域 | 150ms | 1% | 冷建连成功率、热复用稳定 |
| 弱 VPN | 300ms | 2% | 终端、Worktree、Bot 可用不误判 |
| 高延迟出口 | 500ms | 3% | 30–45s 冷预算内建连成功，Agent 发现不误报不可用 |
| 极弱网络 | 800ms | 5% | 有界失败、无资源泄漏、无重复执行、恢复后自动收敛 |
| 突发断网 | 断 10–60s | 100% | 保活检测、daemon PTY 存活 + 重附着 + 画面恢复 |
| 网络切换 | 抖动切网 | 间歇丢包 | 不误杀健康 master、无振荡 |
| 平台维护重启 | 全断 | — | 随机退避恢复、无限流自踩踏、事件快照重同步 |

## Compatibility and rollout

- **v1 移动端中继**：保留 v1 `/ws?v=1`、静态 YAML 与独立预留连接配额，v2 局部异常不影响现有 iPhone 业务。
- **现有 SSH 主机与 `hosts.json`**：直连零改动，`hosts.json` 保持 `version: 1`；关闭开关或降级旧版零损坏。
- **六条架构红线**：活 PTY 保护、协议解耦、React 薄视图、背压隔离、双引擎与可重复构建、跨平台签名公证全部纳入自动化与演练门禁。

## Security and privacy

| 威胁场景 | 缓解机制与已知边界 |
| --- | --- |
| **中继平台被完全攻破** | 1:1 `Noise IK`（加密 flags）+ `Ready` 密钥确认防重放；远端本地 `authorized_clients.json` 为唯一授权权威且仅经 SSH 修改；中继无法解密或登入主机。已知边界：主机无法被任何诚实设备触达期间，恶意中继可阻止中继侧撤销传至主机，一旦任一诚实设备经直连或隧道执行 `elo-uplink revoke` 即永久清除 |
| **首次开启被 MITM / 跨主机串机** | 经用户确认 SSH 指纹的既有通道通过 stdin/stdout 交换公钥；`HostBinding` 代次 + `ResourceHandle` + `ControlPath` 完整身份哈希彻底阻断改址后串机 |
| **远端克隆或本机配置损坏** | `boot_instance_id` 检测活跃克隆冲突并暂停自动接入；`host-uplinks.json` 校验和 + `.bak` + 初始化标记防止损坏后静默降级 `uplink-only` |
| **Space Key 泄露 / 设备丢失** | 独立服务端 `emergency-lockdown` CLI 立即止损；四类删除/撤销严格分离，丢失 Mac 在平台侧即刻断网并持久追踪远端清理任务 |
| **Keychain 锁屏 / Askpass / ProxyCommand** | `CredentialLocked` 暂停去重防重放；`ssh-askpass` 私有 socket（`maxReads=4` + `dispose`，`MOSHI_EPHEMERAL_ASKPASS_SOCK`，随包 `moshi-daemon` 无 `/tmp` 脚本）；Uplink 强制 `StrictHostKeyChecking=yes` + 显式 `ControlPath` |
| **内网横向移动与 DoS** | 远端硬编码仅转发 `127.0.0.1:<ssh_loopback_port>`；分级限流 + 控制/v1 配额预留 + 真实分配内存预算 + 全随机退避防惊群 |

## Alternatives

1. **在 Phase 1 保留 Ed25519 签名策略链或 StreamMux v2**：均在 4 轮评审中确认收益低于复杂度，已收敛为类 `authorized_keys` + 1:1 Noise IK。
2. **引入 Redis / 多活热迁**：Phase 1 单实例 + 在线备份 + 优雅排空即可满足个人/小团队可靠性目标，避免引入重型分布式依赖。
3. **仅靠 `ProxyCommand` 前缀参数阻断主机改址串机**：已在组件级实测中被 `SshPortForwardManager` / `EmbeddedCodeServerManager` 旁路，必须配合 `HostBinding` + `ResourceHandle` 闭环。

## Open questions

1. **M2 中 `rustls` 的加密后端最终选型**：Linux musl 交叉构建是在容器内配 `zig cc`/`musl-gcc` 编译现有 `ring`，还是为 `elo-uplink` 切换纯 Rust crypto provider？（建议在 M2 首日做 30 分钟实测拍板。）

## Decision record

- **2026-12-16 · Round 1 (Codex + Claude)**：收敛为 Phase 1 `SSH-over-Relay` + 单 Space + 独立 `elo-uplink`。
- **2026-12-16 · Round 2 (Codex + Claude)**：补齐构建隔离、Linger 条件、Askpass 契约与 `connectionKey` 稳定性。
- **2026-12-16 · Round 3 (Claude Fable 5.2 `xhigh`)**：落地五项架构减法（类 `authorized_keys`、1:1 Noise IK、直连零改动、删 `ssh -G`、Electron Main 单写）并修正 `ControlPath` 身份哈希。
- **2026-12-16 · Round 4 Production-Maturity Audit (Codex `gpt-6.3-astra` `max`)**：确认五项减法无需推翻，同时定位生产灾备、异常半失败、弱网超时、多机归属及两项实测缺陷（工作台旧缓存旁路 + `SOURCE_DATE_EPOCH` 导致 `installId` 漂移），已全部作为 **C1–C8 契约与弱网矩阵** 合入本 **v2.3 终稿**，具备进入完整工程实施的条件。
