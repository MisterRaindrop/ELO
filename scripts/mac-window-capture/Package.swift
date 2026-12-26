// swift-tools-version: 6.0
import PackageDescription

let package = Package(
    name: "EloWindowCapture",
    platforms: [
        .macOS(.v14)
    ],
    products: [
        .executable(name: "elo-window-capture", targets: ["EloWindowCapture"])
    ],
    targets: [
        .executableTarget(
            name: "EloWindowCapture",
            path: "Sources/EloWindowCapture",
            linkerSettings: [
                .linkedFramework("ScreenCaptureKit"),
                .linkedFramework("VideoToolbox"),
                .linkedFramework("CoreMedia"),
                .linkedFramework("CoreVideo"),
                .linkedFramework("CoreGraphics"),
                .linkedFramework("ApplicationServices"),
                .linkedFramework("AppKit"),
                .linkedFramework("ImageIO"),
                .linkedFramework("UniformTypeIdentifiers")
            ]
        )
    ]
)
