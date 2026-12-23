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
    public static func explain(_ error: any Error) -> ConnectionDiagnosis {
        explain(error, language: .zhHans)
    }

    public static func explain(_ error: any Error, language: ResolvedAppLanguage) -> ConnectionDiagnosis {
        if let transport = error as? MacTransportError { return explain(transport.underlying, language: language) }
        let relayError = error is RelayWebSocketError ? RelaySessionError.map(error) : error
        if let relay = relayError as? RelaySessionError {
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
