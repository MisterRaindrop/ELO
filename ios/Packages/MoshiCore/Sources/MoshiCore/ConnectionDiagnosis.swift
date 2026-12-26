import Foundation
import Network

/// Why the phone could not reach the Mac, in words the user can act on: what most likely went
/// wrong and the one thing to check first. Read off the error the request failed with.
public struct ConnectionDiagnosis: Equatable, Sendable {
    public let cause: String
    public let check: String

    static let unreadablePairing = unreadablePairing(language: .zhHans)

    public static func unreadablePairing(language: ResolvedAppLanguage) -> ConnectionDiagnosis {
        ConnectionDiagnosis(
            cause: language.t("Could not read Mac pairing information", zh: "无法读取 Mac 配对信息"),
            check: language.t(
                "Unlock your iPhone and try again in Connection Settings. To pair again, generate a new QR code in Phone Connection on your Mac.",
                zh: "请解锁手机后在连接设置中重试。需要重新配对时，请在 Mac「手机连接」里生成新的二维码。"
            )
        )
    }

    private static func unreadableResponse(in language: ResolvedAppLanguage) -> Self {
        .init(
            cause: language.t("Your Mac returned an unreadable response", zh: "Mac 回了无法读取的内容"),
            check: language.t(
                "App versions may not match. Update both ELO on Mac and the iPhone app to the latest version.",
                zh: "两端版本可能不一致，请把 ELO 和手机 App 都更新到最新。"
            )
        )
    }

    /// Use fixed text so the diagnosis can be shared in a copied report.
    public static func explain(_ error: any Error, isUplink: Bool = false, targetName: String? = nil) -> ConnectionDiagnosis {
        explain(error, language: .zhHans, isUplink: isUplink, targetName: targetName)
    }

    public static func explain(
        _ error: any Error,
        language: ResolvedAppLanguage,
        isUplink: Bool = false,
        targetName: String? = nil
    ) -> ConnectionDiagnosis {
        if let transport = error as? MacTransportError {
            return explain(transport.underlying, language: language, isUplink: isUplink, targetName: targetName)
        }
        if let ik = error as? NoiseIKError {
            switch ik {
            case .coreNotEnabled:
                return .init(
                    cause: language.t("Direct mobile access is not enabled on this host", zh: "这台主机尚未开启手机直连（Core 通道未启用）"),
                    check: language.t(
                        "Re-run elo-uplink up --with-core on the host and make sure elo-core serve --uplink-uds is running.",
                        zh: "请在远端主机使用 elo-uplink up --with-core 重新接入，并确认 elo-core serve --uplink-uds 正在运行。"
                    )
                )
            case .coreUnavailable:
                return .init(
                    cause: language.t("Host relay is online, but elo-core is not running", zh: "主机中继在线，但 elo-core 服务未运行"),
                    check: language.t(
                        "Start elo-core serve --uplink-uds on this Linux host and retry.",
                        zh: "请在远端 Linux 主机启动 elo-core serve --uplink-uds 后重试。"
                    )
                )
            case .coreUnsupported:
                return .init(
                    cause: language.t("Host elo-uplink version is too old for direct mobile access", zh: "主机 elo-uplink 版本过旧，暂不支持手机直连"),
                    check: language.t(
                        "Upgrade elo-uplink on the host and enable --with-core.",
                        zh: "请升级远端主机的 elo-uplink 并开启 --with-core。"
                    )
                )
            case .unauthorized:
                return .init(
                    cause: language.t("This iPhone is not authorized in the host's DeviceRoster", zh: "这台手机尚未获得该主机的空间授权"),
                    check: language.t(
                        "Refresh the Space roster after your primary Mac publishes the updated grant.",
                        zh: "请在主控 Mac 发布新版名单后点击“同步 Space 主机名单”。"
                    )
                )
            case .readyRejected(let reason):
                return .init(
                    cause: language.t("Host rejected the relay tunnel (\(reason))", zh: "主机拒绝了中继隧道（\(reason)）"),
                    check: language.t(
                        "Verify elo-uplink and elo-core status on the target host.",
                        zh: "请检查目标主机的 elo-uplink 与 elo-core 运行状态。"
                    )
                )
            default:
                return .init(
                    cause: language.t("Encrypted relay handshake failed", zh: "中继加密握手失败"),
                    check: language.t(
                        "Refresh the Space roster in case the host key changed, then retry.",
                        zh: "如果主机密钥已轮换，请同步 Space 主机名单后重试。"
                    )
                )
            }
        }
        let relayError = error is RelayWebSocketError ? RelaySessionError.map(error) : error
        if let relay = relayError as? RelaySessionError {
            if isUplink {
                let name = targetName ?? language.t("the host", zh: "目标主机")
                let check: String = switch relay {
                case .macOffline:
                    language.t("\(name) is currently offline on the relay. Confirm elo-uplink serve is running.",
                               zh: "\(name) 当前在中继上离线，请确认远端 elo-uplink serve 正在运行。")
                case .revoked:
                    language.t("This iPhone's Space credential was revoked. Re-join the Space to reconnect.",
                               zh: "这台手机的空间凭据已被撤销，请重新加入 Uplink 空间。")
                default:
                    relay.errorDescription ?? ""
                }
                return .init(
                    cause: language.t("Relay Uplink connection issue", zh: "中继直连异常"),
                    check: check
                )
            }
            return .init(
                cause: language.t("Self-hosted relay connection issue", zh: "自建中继连接异常"),
                check: relay.errorDescription ?? ""
            )
        }
        if let access = error as? MacNetworkAccessError {
            return .init(
                cause: language.t("No available network route on this iPhone", zh: "手机没有可用的网络通路"),
                check: access.errorDescription ?? ""
            )
        }
        if let mac = error as? MacError {
            switch mac {
            case .server(let message) where message.contains("证书") || message.lowercased().contains("certificate"):
                return .init(
                    cause: language.t("Your Mac's certificate no longer matches this pairing", zh: "Mac 的证书和配对时的不一致"),
                    check: language.t(
                        "Your Mac may have been reinstalled or rotated its pairing credentials. Generate a new QR code in Phone Connection on your Mac.",
                        zh: "Mac 可能重装过或换了配对信息。请在 Mac「手机连接」里重新生成二维码配对。"
                    )
                )
            case .server(let message) where message.contains("授权已失效") || message.contains("重新与 Mac 配对") || message.lowercased().contains("revoked") || message.lowercased().contains("unauthorized"):
                return .init(
                    cause: language.t("This iPhone's Mac authorization has expired", zh: "手机的 Mac 连接授权已失效"),
                    check: language.t(
                        "Generate a new QR code in Phone Connection on your Mac to pair again.",
                        zh: "请在 Mac「手机连接」里重新生成二维码配对。"
                    )
                )
            case .server, .http:
                return .init(
                    cause: language.t("Your Mac received the request but returned an error", zh: "Mac 收到了请求，但处理出错"),
                    check: language.t(
                        "Check Phone Connection in the Mac menu bar and restart it if needed. If authorization expired, pair again.",
                        zh: "请在 Mac 菜单栏查看「手机连接」服务是否正常，必要时重启它；如果提示授权失效，请重新配对。"
                    )
                )
            case .protocolMismatch, .invalidResponse:
                return unreadableResponse(in: language)
            default: break
            }
        }
        if error is DecodingError { return unreadableResponse(in: language) }
        if let url = error as? URLError, url.code == .timedOut {
            return .init(
                cause: language.t("Request timed out waiting for your Mac", zh: "请求发出去了，但 Mac 一直没回应（超时）"),
                check: language.t(
                    "Your Mac may be asleep, ELO may not be running, or Tailscale may be unreachable. Check if your Mac is online in Tailscale.",
                    zh: "Mac 可能在休眠或 ELO 没在运行；也可能 Tailscale 不通。先在手机 Tailscale 里看这台 Mac 是否在线。"
                )
            )
        }
        if let network = error as? NWError {
            switch network {
            case .posix(.ECONNREFUSED):
                return .init(
                    cause: language.t("Found your Mac, but it refused the connection", zh: "找到了 Mac，但它拒绝了连接"),
                    check: language.t(
                        "Your Mac is online, but Phone Connection is turned off. Open Phone Connection from the Mac menu bar.",
                        zh: "Mac 在线，只是手机连接服务没开。请在 Mac 菜单栏打开「手机连接」。"
                    )
                )
            case .posix(.EHOSTUNREACH), .posix(.ENETUNREACH), .posix(.EHOSTDOWN), .posix(.ENETDOWN):
                return .init(
                    cause: language.t("Cannot reach your Mac over the network", zh: "手机到 Mac 的网络不通"),
                    check: language.t(
                        "Make sure Tailscale is signed in and online on both devices, and your Mac is awake.",
                        zh: "请确认两端 Tailscale 都已登录并在线，Mac 没有休眠。"
                    )
                )
            case .posix(.ECONNRESET), .posix(.EPIPE), .posix(.ECONNABORTED):
                return .init(
                    cause: language.t("Connection was interrupted mid-request", zh: "连接在中途被断开"),
                    check: language.t(
                        "The network may have switched or your Mac restarted the service. Try again once.",
                        zh: "网络刚刚切换或 Mac 重启了服务，通常重试一次即可。"
                    )
                )
            case .posix(.ETIMEDOUT):
                return .init(
                    cause: language.t("Timed out connecting to your Mac", zh: "连接 Mac 超时"),
                    check: language.t(
                        "Your Mac may be asleep or Tailscale may be unreachable. Check if your Mac is online in Tailscale.",
                        zh: "Mac 可能在休眠，或 Tailscale 不通。先在手机 Tailscale 里看这台 Mac 是否在线。"
                    )
                )
            case .dns:
                return .init(
                    cause: language.t("Could not resolve your Mac's address", zh: "找不到 Mac 的地址"),
                    check: language.t(
                        "Your Mac's name cannot be resolved while Tailscale is disconnected. Open Tailscale on your iPhone first.",
                        zh: "Tailscale 没连上时，Mac 的名字无法解析。请先打开手机 Tailscale。"
                    )
                )
            case .tls:
                return .init(
                    cause: language.t("Encrypted handshake with your Mac failed", zh: "和 Mac 的加密握手失败"),
                    check: language.t(
                        "Your Mac's certificate may have changed. Generate a new QR code in Phone Connection on your Mac.",
                        zh: "Mac 的证书可能变了。请在 Mac「手机连接」里重新生成二维码配对。"
                    )
                )
            default: break
            }
        }
        if isUplink {
            let name = targetName ?? language.t("this host", zh: "目标主机")
            return .init(
                cause: language.t("Unable to reach \(name) via relay", zh: "暂时无法通过中继连接 \(name)"),
                check: language.t(
                    "Confirm your relay server is reachable and elo-uplink serve + elo-core are running on \(name).",
                    zh: "请确认中继服务器可访问，且 \(name) 上的 elo-uplink serve 与 elo-core 正在运行。"
                )
            )
        }
        return .init(
            cause: language.t("Unable to connect to your Mac", zh: "暂时无法连接 Mac"),
            check: language.t(
                "Make sure Tailscale is online on both devices, your Mac is awake, and Phone Connection is enabled in the Mac menu bar.",
                zh: "请确认两端 Tailscale 在线，Mac 没有休眠，并在 Mac 菜单栏检查「手机连接」服务已开启。"
            )
        )
    }
}

/// The last connection events, for the "复制诊断信息" button.
/// Record only app-authored event text suitable for sharing.
public struct ConnectionLog: Equatable, Sendable {
    public private(set) var lines: [String] = []
    public static let capacity = 30
    public init() {}
    public mutating func record(_ event: String, at date: Date = .now) {
        let time = date.formatted(.iso8601.time(includingFractionalSeconds: false))
        lines.append("\(time) \(event)")
        if lines.count > Self.capacity { lines.removeFirst(lines.count - Self.capacity) }
    }
}
