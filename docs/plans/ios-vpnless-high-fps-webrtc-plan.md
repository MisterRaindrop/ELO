# ELO iOS 免 VPN 高帧率（60–120 FPS）实时画面与交互方案（v3 · 架构与安全双轮复审定稿）

> **状态**：Approved for Phase 0 & Phase 1（已完成两轮独立安全与架构交叉评审，全部 P0/P1 阻断项均已闭合）
> **适用范围**：ELO Mac 端（macOS 14+ / Swift 6 `EloWindowCapture` + Electron `mobile-server.ts`）、ELO iOS 端（iOS 18+ / Swift 6 `Moshi`）、自建打洞/中继辅助节点（主流 Linux 发行版）
> **脱敏说明**：本文档中的公网示例地址采用 RFC 5737 文档保留网段（`203.0.113.8`、`relay.example.com`），私网/CGNAT/IPv6 地址段仅作通用安全 ACL 规则参考，不包含任何真实服务器地址、基础设施规格或密钥凭证。

---

## 1. 背景、目标与真实物理边界

### 1.1 当前现状与瓶颈
ELO 现有 iOS 端已具备 Mac 应用窗口与 iOS 模拟器实时画面预览及交互能力（v1 Relay 已有独立 `video` 通道，Uplink 模式并入 bulk 通道），但在「手机不开 VPN、走 TCP/WebSocket 中继」路径下存在三类硬瓶颈：

1. **低带宽中继出网瓶颈**：低带宽中继节点只要承载视频转发，物理带宽上限就难以支撑高帧率画面（1080p 60 fps 通常需 4–8 Mbps，120 fps 需 10–20+ Mbps）。
2. **TCP 队头阻塞与流控窗口**：
   - 120 fps 每帧间隔仅 **8.3 ms**；移动网络下 TCP 一次丢包重传（50–100 ms）即可导致连续掉帧。
   - `StreamMux`（`src/main/mobile/relay/stream-mux.ts`）的流级信用窗口 `MUX_WINDOW = 128 KiB`，在高 RTT 移动网络下限制单流吞吐上限。
3. **当前采集与编码配置**：
   - `EloWindowCapture`（`Models.swift`）当前 `relay` 档位固定 `20 fps / 950 Kbps` H.264 Baseline；
   - `mobile-simulator-helper.cjs`（`serve-sim 0.10.2`）固定 5 秒 GOP 且 `relay` 档位为 `15 fps / 800 Kbps`。

### 1.2 分阶段产品目标
- **手机端零 VPN**：iPhone 无需开启任何系统级 VPN，在 4G/5G/Wi-Fi 下打开 ELO 即可连接。
- **首版核心交付（稳跑 60 FPS）**：
  - 同一局域网 / 优质公网 P2P（IPv4 或 IPv6 直连）：Mac 窗口实现 **720p60 → 1080p60**（硬件 H.264 Level 5.1/5.2）+ DataChannel 低延迟输入；
  - 低带宽 TURN/TURNS 中继兜底：自动收敛至单路 **720p 24–30 fps / ≤ 2.5 Mbps**；
  - TCP `moshi-relay` 最终兜底：保留现有 **15–20 fps** 通道。
- **二期实验目标（HEVC + 120 FPS）**：
  - 在完成自定义 Apple VideoToolbox HEVC 编解码工厂（或经审计的带补丁 SDK）及自定义 120Hz Metal 渲染器后，在双端 120Hz 硬件 + 优质 P2P 条件下开展 **1080p120** 实验验证。
- **iOS 模拟器目标**：
  - 首版继续保留现有 `serve-sim` 路线确保触控坐标零偏差；统一改用 `ScreenCaptureKit` 采集模拟器窗口作为独立后续里程碑（需先完成边框裁剪、UDID 精确绑定及独立 `SimHID` 验证）。

### 1.3 非目标与物理边界
- 不承诺在双端严格对称 NAT 或企业网完全封锁 UDP 的环境下实现 P2P 直连；此类场景自动降级到 L2（TURN/TURNS）或 L3（现有 `moshi-relay` TCP）。
- 独立度量五类 FPS（Capture / Encode / Receive / Decode / **Present FPS**）及两类延迟（单向画面变化到上屏延迟、双向触控到画面响应延迟）。
- 首版后端覆盖 Electron `src/main/mobile/mobile-server.ts`；Rust 侧 `crates/elo-mobile/src/server.rs` 单独排期对齐，旧版本与 Uplink 模式通过能力位（`mobile:simulator-rtc`）自动沿用 L3。

---

## 2. 总体架构与统一会话状态机

核心原则：**同一 `simulatorID` 会话内挂载多级传输（L1/L2/L3），控制面/信令复用现有加密授权链路（隔离为独立会话信令），媒体面与高频输入独立走 WebRTC P2P UDP 打洞，服务端与本机均实施纵深隔离。**

```mermaid
flowchart LR
    subgraph iPhone["iPhone (iOS 18+, 无 VPN, ProMotion 120Hz)"]
        UI["统一播放器抽象层\n(自定义 Metal 120Hz / AVSampleBufferDisplayLayer)"]
        DC_IOS["WebRTC 双 DataChannel\n(共享递增 inputSeq)"]
    end

    subgraph VPS["自建辅助节点 (203.0.113.8 / turn.relay.example.com)"]
        MR["moshi-relay (:8443 TLS 1.3)\n加密转发 + TURN 短期凭证签发接口"]
        CT["coturn >= 4.17.0\n独立用户 turnserver + nftables 默认拒绝出站"]
    end

    subgraph Mac["Mac (macOS 14+, Apple Silicon)"]
        MS["Electron mobile-server.ts\n统一 simulatorID 会话 / 授权巡检 / 独立 RTC 信令"]
        WC["EloWindowCapture (Swift 6, 无继承权限)\nScreenCaptureKit → 单一激活编码器 + 输入校验器"]
        INJ["窗口绑定型 InputInjector"]
    end

    iPhone <-->|"1. 独立会话信令 (绑定 simulatorID)\n中继走 Noise NK / 直连走证书锁定 TLS"| MR
    MR <-->|"加密信道 + serverId/serverSecret 签发 TURN 凭证"| MS
    MS <-->|"双匿名 socketpair (控制/租约通道 + L3 媒体通道)"| WC
    iPhone -.->|"2. STUN / TURNS(:5349) / TURN(:3478)"| CT
    WC -.->|"2. STUN / TURNS(:5349) / TURN(:3478)"| CT
    WC ==>|"3. P2P UDP 直连 (DTLS-SRTP 60~120 fps)"| UI
    DC_IOS ==>|"3. DataChannel (inputSeq + gestureId + opId)"| INJ
```

### 2.1 统一会话状态机（闭合 L1/L2/L3 切换）

所有预览统一先通过 `POST /v1/simulator/open` 创建唯一的 `simulatorID`（不再由 `/rtc/open` 另建会话，彻底避免与 `mobile-simulator.ts:106` 单设备单会话约束冲突）。

| 状态 | 触发进入条件 | 允许的输入通道（唯一） | 超时 / 冷却 / 迁移规则 |
| --- | --- | --- | --- |
| `negotiating` | iOS 调用 `/v1/simulator/rtc/open`（携带已有 `simulatorID`） | 无（或暂走 L3 控制面直到切流完成） | ICE 建连超时（默认 5s）→ `switching(to=L3)`；安全/指纹校验失败 → 直接 `closed` |
| `L1` (P2P Direct) | `selectedCandidatePairId` 对应本地与远端候选均非 `relay` | WebRTC DataChannel（绑定当前 `generation`） | 保守码率起步，稳定后升至 60 fps；蜂窝默认限流；首帧超时/持续卡顿/断链 → `switching`（切网由 iOS 调 `/rtc/restart` 递增 `generation`） |
| `L2` (TURN/TURNS) | 任一端选中候选为 `relay` | WebRTC DataChannel（绑定当前 `generation`） | 锁定单路 ≤ 2.5 Mbps / 24–30 fps；若探测恢复直连且过冷却期（≥ 15s）可升回 `L1`；不可用 → `switching(to=L3)` |
| `switching` | 路径降级、升级或 ICE Restart 期间 | 冻结旧通道输入，仅新通道就绪并确认 `generation` 后接管 | 切流冷却期 ≥ 15s 防振荡；信令短暂断链（如 `RelaySessionManager.invalidateForPathChange()`）**不销毁活跃会话**，仅挂起信令待重连 |
| `L3` (TCP Fallback) | UDP 不可达、旧版/Uplink 模式或 L1/L2 失败 | 现有 `/v1/simulator/input`（与 DataChannel 共用 `opId` 去重） | 通过同一 `simulatorID` 的 L3 媒体 `socketpair` 传输，保留固定 GOP 恢复机制；不重新调用 `/v1/simulator/open` |
| `closed` | 显式关闭、窗口关闭、锁屏、撤权、租约到期、安全错误 | 全部拒绝 | 立即停采、停发、清队列、松开按键/鼠标、关闭 `RTCPeerConnection` 并通知 iOS 清屏与清空 PiP |

> **硬性安全红线**：DTLS 指纹不匹配、设备撤权、授权校验失败属于安全错误，**严禁**触发 L1/L2 → L3 自动降级，必须直接进入 `closed`。

---

## 3. 核心模块定稿设计

### 3.1 服务端 `coturn >= 4.17.0` 强加固与 `nftables` 默认拒绝隔离

1. **版本硬要求（闭合全部已知 SSRF/DoS CVE）**：
   - 必须部署 **`coturn >= 4.17.0`**（锁定具体发行版与校验和），修复旧发行版包中的 CVE-2026-27624（4.9.0）、CVE-2026-53450（4.13.0）、CVE-2026-73212（4.13.1）、CVE-2026-68554（4.15.0）、CVE-2026-73214（4.16.0）、CVE-2026-73215（4.17.0）。
2. **`/etc/turnserver.conf` 合法配置基线（`0640 root:turnserver`，启动前校验非占位符）**：
   - `coturn` **不支持 CIDR 写法**（写 `/96`、`/7` 会直接 `exit(-1)`），所有 `denied-peer-ip` 必须使用 **`起-止` 范围格式**；
   - 新版 `coturn` 会在比对前自动将 IPv4-mapped IPv6、6to4 与 `64:ff9b::/96` 还原为 IPv4，因此无需也禁止写非法 CIDR 行；
   - 1:1 NAT 云主机场景下，`relay-ip` 必须填**本机私网 IP（`<VPS_PRIVATE_IP>`）**；
   - 必须显式配置 `cert` 与 `pkey`（否则 `5349` TURNS 会静默关闭），移除已废弃/不被识别的 `no-loopback-peers`、`no-tlsv1`、`no-tlsv1_1`；
   - **`bps-capacity` 按“最大并发 Allocation × `max-bps`”计算**（`coturn` 按 Allocation 预留容量，过小会饿死第 2 个 Allocation）；`user-quota >= 4` 以容纳多网卡/UDP+TLS/ICE Restart；真实服务器总带宽上限改由内核 `tc` 与发送端码率控制保证，“仅允许 1 路并发 TURN 视频”由凭证签发服务强约束。
   ```ini
   listening-port=3478
   tls-listening-port=5349
   listening-ip=<VPS_PRIVATE_IP>
   relay-ip=<VPS_PRIVATE_IP>
   external-ip=203.0.113.8/<VPS_PRIVATE_IP>
   min-port=50000
   max-port=50500

   cert=/etc/coturn/certs/fullchain.pem
   pkey=/etc/coturn/certs/privkey.pem
   realm=turn.relay.example.com
   use-auth-secret
   static-auth-secret=<REPLACE_WITH_256BIT_RANDOM_HEX>
   stale-nonce=600

   fingerprint
   no-tcp-relay
   no-multicast-peers
   no-cli

   # max-bps 单位为 Bytes/s（350000 B/s ≈ 2.8 Mbps/allocation）
   # bps-capacity 按最大并发 allocation 预留（例如 8 * 350000 = 2800000），真实总出口由 tc 限速
   max-bps=350000
   bps-capacity=2800000
   total-quota=16
   user-quota=4

   # 严格使用 起-止 范围格式（禁用 CIDR）
   denied-peer-ip=0.0.0.0-0.255.255.255
   denied-peer-ip=10.0.0.0-10.255.255.255
   denied-peer-ip=100.64.0.0-100.127.255.255
   denied-peer-ip=127.0.0.0-127.255.255.255
   denied-peer-ip=168.63.129.16-168.63.129.16
   denied-peer-ip=169.254.0.0-169.254.255.255
   denied-peer-ip=172.16.0.0-172.31.255.255
   denied-peer-ip=192.0.0.0-192.0.0.255
   denied-peer-ip=192.0.2.0-192.0.2.255
   denied-peer-ip=192.168.0.0-192.168.255.255
   denied-peer-ip=198.18.0.0-198.19.255.255
   denied-peer-ip=224.0.0.0-255.255.255.255
   # 注意：勿将 IPv6 未指定地址设为拒绝区间的两个端点（coturn 4.19.2 会将其误判为通配，拦截全部 IPv4 公网 peer）
   denied-peer-ip=::1-::1
   denied-peer-ip=64:ff9b:1::-64:ff9b:1:ffff:ffff:ffff:ffff:ffff
   denied-peer-ip=2001::-2001:0:ffff:ffff:ffff:ffff:ffff:ffff
   denied-peer-ip=fc00::-fdff:ffff:ffff:ffff:ffff:ffff:ffff:ffff
   denied-peer-ip=fe80::-febf:ffff:ffff:ffff:ffff:ffff:ffff:ffff
   ```
3. **第二层：内核 `nftables` 对 `turnserver` 用户的默认拒绝出站骨架**：
   - `external-ip=公网/私网` 会使 `coturn` 内部自动将 `<VPS_PRIVATE_IP>` 列入白名单，而全量丢弃 RFC1918 又会误伤“双端均走同一 TURN（relay-to-relay）”场景。因此必须采用按顺序匹配的**默认拒绝规则**（部署时实测验证）：
     1. 放行 `meta skuid turnserver` 源端口为 `3478`（UDP/TCP）或 `5349`（TCP）的应答报文；
     2. 放行发往 `<VPS_PRIVATE_IP>` 且 **UDP 源端口与目的端口均在 `50000-50500`** 的中继对中继流量（堵死本机其他所有 UDP 端口）；
     3. 丢弃发往其余本机地址、回环、RFC1918 私网、CGNAT/Tailscale（`100.64.0.0/10`、`fd7a:115c:a1e0::/48`）、云元数据及云内部服务地址（`169.254.0.0/16`、`168.63.129.16`、`fd00:ec2::254` 等）、容器网桥的全部报文；
     4. 放行源端口在 `50000-50500` 的其余公网 UDP 媒体报文（`coturn` 按此配置无需 DNS，不放行 53 端口）；
     5. **默认拒绝其余一切出站**。
   - 未完成双栈规则实测前，暂不开放 IPv6 TURN Relay；`coturn` 日志设置短期滚动（≤ 24h）。

### 3.2 TURN 凭证签发服务（复用 `moshi-relay` 认证，纳入 Phase 2 退出条件）
- **鉴权方式**：在 `moshi-relay`（或同机仅监听回环、由 `moshi-relay` 代理的独立轻量模块）新增受控签发接口，**直接复用 `moshi-relay` 现有的 `serverId + serverSecret` Bearer 认证**（见 `services/moshi-relay/hub.go:300`）。
- **主密钥隔离**：`coturn` 的 `static-auth-secret` **只存 VPS 本机**，Mac 与 iPhone 均不持有长期主密钥。Mac 使用自己的 `serverId + serverSecret` 申请本次会话的短期凭证（按 `serverId` 限流，并由签发服务强约束单 `serverId` 同时仅允许 1 路 TURN 视频会话），再经加密信令代发给本次会话的 iPhone。未配置自建中继的用户仅使用 L1（P2P 直连）。
- **凭证与 Allocation 生命周期边界**：遵循 TURN REST 草案（`draft-uberti-behave-turn-rest-00`），`username = <exp>:<stable_pseudonymous_device_id>`，TTL ≤ 600 秒。明确一点：**`coturn` Refresh 阶段复用已缓存密钥、不会因时间戳到期自动中断已有 Allocation**；因此紧急撤权或泄露处置时，需通过受控管理脚本按用户名清理/断开活跃 Allocation 并轮换 `static-auth-secret`。

### 3.3 独立会话信令与身份绑定（`src/main/mobile/mobile-server.ts`）
- **绝不复用 `/v1/events`**（避免向其他设备与 `read-only` 设备广播 ICE 候选及 50 ms 合并丢包）。
- 全部接口均受现有认证门禁保护（未认证 `401`，`read-only` / `projectRestricted` `403`），且**严禁在 `once()` 幂等缓存中保存 SDP 或 TURN 凭证**：
  - `POST /v1/simulator/rtc/open`：接收已有 `simulatorID`、`preferredFPS`、`preferredCodec`；返回 `generation`、`sdpOffer` 及短期 ICE/TURN 配置（不含任何本机端口/Token）。
  - `POST /v1/simulator/rtc/answer`：校验 `simulatorID + generation + ownerDeviceId`，验证 iOS SDP Answer 与 DTLS 指纹。
  - `POST /v1/simulator/rtc/restart`：由 iPhone 在网络切换时发起，递增 `generation` 并触发 Mac 生成新的 ICE Restart Offer。
  - `POST /v1/simulator/rtc/ice`：上行提交远端 Candidate（校验 `ufrag` 与数量上限）。
  - `POST /v1/simulator/rtc/poll`：按 `deviceId + simulatorID + generation + cursor` 严格隔离的长轮询接口，拉取 Mac 侧增量 ICE Candidate 与状态。
  - `POST /v1/simulator/rtc/close`：关闭当前 RTC 传输（可选择回落 L3 或彻底关闭会话）。
- **服务端会话状态与授权校验**：保存 `simulatorID`、`ownerDeviceId`、`deviceAuthEpoch`（**按设备维度维护或直接调用 `isAuthorized(device)`**，不复用全局 `authEpoch` 避免撤销一台设备误伤其他设备）、`captureTarget`（`windowID + pid + bundleID`）、`generation`、双方 DTLS 指纹、`ice-ufrag`、`expiresAt`。
- **SDP 与远端 Candidate 校验**：仅允许 1 video + 1 application DataChannel，断言 `disableEncryption = false`、DTLS 1.2+、禁用 TCP 候选、禁止信令指定白名单外的外部 TURN URL；对远端候选**允许与 Mac 当前网卡同网段的局域网私网地址**（保障 L1 局域网直连），拒绝回环、组播、云元数据及其他不相关私网段。
- **能力协商**：新增能力位 `mobile:simulator-rtc`（同时将 `NSLocalNetworkUsageDescription` 补齐到 `package.json` 的 `extendInfo`，满足 macOS 15+ helper 局域网 UDP 权限要求）。

### 3.4 Phase 0 现存隐私/控制缺陷与双 `socketpair` IPC 修复
1. **彻底消除跨窗采集与错窗输入**：
   - 会话绑定 `windowID + pid + bundleID`；禁用 `CaptureEngine.swift:162-168` + `WindowCatalog.swift:46-57` 的 `findReplacementWindow` 自动换窗（原窗口关闭直接进入 `closed`）；移除 `ElementInspector.swift:201-203` 标题失配时回退首个 CDP 页面的逻辑；
   - `InputInjector` 注入前必须实时确认目标 `windowID` 存在、前台焦点且未被遮挡，无法确认即拒收。
2. **双匿名 `socketpair` + 短租约 + 明确停流 SLA**：
   - 将 `EloWindowCapture` 与 Electron 间的本机 HTTP+Token 替换为父进程创建的**两条继承匿名 `socketpair`**（一条专用控制与 1 秒授权租约心跳，一条专用 L3 媒体流，避免视频拥塞堵死心跳；同时保留 `simulatorID` 统一驱动 L3，不再走 `127.0.0.1` HTTP）；
   - 明确两档停流 SLA：
     - **显式撤权 / `socketpair` 断开 / Mac 锁屏 / 屏保 / 休眠 / 录屏权限失效**：主进程先发撤权指令、清空排队输入、停采停发，并在 **≤ 1 秒内**强制结束（将 `mobile-simulator.ts:336-341` 的 `SIGTERM→SIGKILL` 等待从 3 秒收紧至 1 秒）；
     - **Electron 主进程异常卡死（无响应但未退出）**：helper 侧 2 秒未收到租约续签即自杀停流，确保 **≤ 3 秒内**彻底切断。
   - 解锁后**绝不自动恢复**推流，并通知 iOS 同步清屏及清空 PiP 缓存帧。
   - RTC 活跃期间独立续期会话，不受现有 120 秒无 HTTP 流超时回收误杀。

### 3.5 Mac 采集编码、iOS 120Hz 渲染与双通道保序输入
1. **Mac 采集与编解码**：
   - 拆分 `ScreenCaptureKit` 采集与编码器生命周期（默认仅启用当前传输对应的单一编码器）；`queueDepth` 提至 `4–6`；按显示器真实刷新率协商帧率上限；
   - **首版（Phase 2）**：硬件 H.264，显式协商 **Level 5.1（1080p120）或 5.2（1440p120）** + `maxFramerate`，禁 B 帧，禁用 WebRTC 音频设备模块；
   - **二期（Phase 4）**：HEVC 自研两端 VideoToolbox 编解码工厂（或经审计分支）+ 1080p120 实验档。
2. **iOS 120Hz 渲染与多入口统一**：
   - `ios/Moshi/Info.plist` 已含 `CADisableMinimumFrameDurationOnPhone = YES`（无需重复配置）；
   - 避开上游 `RTCMTLRenderer.mm` 写死 `preferredFramesPerSecond = 30` 的坑，采用**自定义 Metal 渲染器**（配置 `CAFrameRateRange`）或沿用 `AVSampleBufferDisplayLayer`，并通过统一播放器抽象层覆盖 `PreviewHubView.swift`、`SessionSimulatorOverlay.swift`、`HostPreviewView.swift` 及 PiP。
3. **Swift 侧输入校验与双通道统一排序**：
   - 在 Swift 侧实现与 `sanitizeDesktopInput` 等价校验并共用测试向量；**透传 `opId` 并在 Swift 注入器侧完成 L1/L2/L3 跨通道去重**；两端同步在白名单中补齐 `cancel`；
   - 服务端实施按设备与会话的令牌桶限流、有界队列、单包上限与拒绝未知 DataChannel；
   - **双通道共享单调递增 `inputSeq`**：
     - `input-reliable`（`isOrdered = true`）：`begin`、`end`、`cancel`、`tap`、`doubleTap`、`rightClick`、`scroll`、`key`、`text`、`home`（仅模拟器）；
     - `input-realtime`（`isOrdered = false, maxRetransmits = 0`）：`move`、`hover`——早于最近已处理可靠事件 `inputSeq` 的实时包直接丢弃；未见 `begin` 的 `move` 仅暂存最新 1 条，断线或撤权自动合成 `end` 并释放按键。

### 3.6 供应链、代码签名与最小权限（对齐现有 electron-builder 流程）
- **两步分离校验**：构建阶段对上游 `WebRTC.xcframework` 与 `Package.resolved` 做 **SHA-256 锁定校验**（并纳入 `scripts/prepare-mac-window-capture.sh` 缓存摘要，同步复制 Framework 与修正 `rpath`）；打包签名阶段用本团队证书**重签 `WebRTC.framework` 与 `EloWindowCapture`**，终审校验本团队 **TeamID**、Hardened Runtime 与 Gatekeeper 公证（满足开启 Library Validation 后的同 Team 加载要求）。
- **杜绝继承权限**：照搬仓库 Rust 二进制做法——在 `macOptions.sign` 钩子中先用无权限/最小权限给 `EloWindowCapture` 签名，再将其加入 electron-builder `ignore` 列表（绕开 `after-sign.cjs:205` 跳过已签名二进制的陷阱），并自动化断言 helper **零继承** `build/entitlements.mac.inherit.plist` 中的 JIT、未签名内存、关闭 Library Validation 与麦克风权限；对本地 ad-hoc 开发包单独写明签名与加载测试说明。
- **全链路日志脱敏**：默认禁止 Electron、Swift、WebRTC 原生日志、RTC Event Log、崩溃转储、诊断导出包与 `coturn` 日志记录完整 SDP、`ice-pwd`/`ice-ufrag`、TURN 凭证、公私网 IP、窗口标题、AX/CDP 文本、原始帧/截图及按键明文。

---

## 4. 最终分阶段实施路线与退出闸门

| 阶段 | 核心交付 | 硬性退出闸门 |
| --- | --- | --- |
| **Phase 0（可立即开工）** | 禁用 `findReplacementWindow` 自动换窗；修复 `ElementInspector` 回退；强化窗口焦点/遮挡校验；双匿名 `socketpair` + 租约 + 锁屏停流；收紧 `SIGKILL` 至 1s | 关闭目标窗口不切窗；显式撤权/锁屏/断管 ≤ 1s 停流停输入；主进程 `kill -9` / 卡死 ≤ 3s 自动停流 |
| **Phase 1（服务器实测）** | 部署 `coturn >= 4.17.0` + 合法 `起-止` 配置 + `cert`/`pkey` TURNS 5349 + `nftables` 默认拒绝出站 + `tc` 限速；按三网 4G/5G、Wi-Fi、IPv4/IPv6、NAT64 矩阵各测 ≥ 30 次 | `coturn` 零报错启动且 5349 TLS 握手成功；SSRF 全部拦截且正常公网/中继对中继可通；输出真实直连率与 P95 RTT |
| **Phase 2（60 FPS 核心闭环）** | `moshi-relay` 集成 TURN 短期凭证签发接口；实现 `/v1/simulator/rtc/*`（含 `/restart`、`/poll`）与 `mobile:simulator-rtc` 能力位；接入 WebRTC SDK（H.264 Level 5.1/5.2）+ 自定义 Metal 渲染器 + Swift 校验与共享 `inputSeq` 双 DataChannel | 多设备/只读设备零信令串流；撤权 ≤ 1s 断开并清理 TURN Allocation；Mac 窗口在局域网与优质 P2P 稳跑 720p60–1080p60 |
| **Phase 3（降级、统一入口与发行）** | 同一 `simulatorID` 内实现 L1↔L2↔L3 状态机与冷却期；统一 iOS 全部预览入口与 PiP；补齐 `macOptions.sign` 重签、`WebRTC.framework` 打包、`NSLocalNetworkUsageDescription` 与公证 | Wi-Fi↔5G 切网可自动恢复且输入不重复；helper 零多余权限；公证、Gatekeeper 与脱敏扫描全通过 |
| **Phase 4（HEVC / 120 FPS / 模拟器统一）** | 自研 Apple VideoToolbox HEVC 编解码工厂；1080p120 实测（五类 FPS + 温控/功耗）；模拟器窗口边框裁剪 + `geometryRevision` + 独立 `SimHID` 验证 | 实测 Present FPS 达标且模拟器触控零偏移后开放实验开关 |

---

## 5. 双轮交叉审核记录

- **Round 1（Codex + Claude 并行对抗式评审）**：定位并修复 `/v1/events` 跨设备广播泄露、Noise NK 会话绑定、现有 `CaptureEngine`/`WindowCatalog`/`InputInjector` 跨窗与全局输入隔离、`coturn` 旧版 CVE 与 `max-bps` 字节单位错误、预编译 SDK 无 Apple HEVC 与 H.264 Level 3.1 上限、上游 `RTCMTLRenderer` 30 FPS 限制及供应链权限继承问题。
- **Round 2（Claude 架构与安全复审）**：确认整体分层架构成立、密钥与身份信息脱敏干净，进一步闭合了 `coturn` 拒绝 CIDR 写法、更新至 `>= 4.17.0`（覆盖 CVE-2026-73212/68554/73214/73215）、TURNS 证书配置、`simulatorID` 统一会话与 `/rtc/restart` 状态机、双 `socketpair`、TURN 签发复用 `moshi-relay` Bearer 鉴权、`nftables` 中继对中继防误伤与 `external-ip` 自白名单漏洞、`bps-capacity` 配额预留算法、共享 `inputSeq`/`opId` 去重、macOS 15 本地网络权限及 `macOptions.sign` 重签链路等全部 2 项 P0 与 5 项 P1 细节，形成本 v3 定稿。
