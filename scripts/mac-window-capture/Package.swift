// swift-tools-version: 6.0
import PackageDescription

let package = Package(
    name: "EloWindowCapture",
    platforms: [
        .macOS(.v14)
    ],
    products: [
        .executable(name: "elo-window-capture", targets: ["EloWindowCaptureCLI"])
    ],
    dependencies: [
        .package(url: "https://github.com/stasel/WebRTC.git", exact: "159.0.0")
    ],
    targets: [
        .executableTarget(
            name: "EloWindowCaptureCLI",
            dependencies: ["EloWindowCapture"]
        ),
        .target(
            name: "EloWindowCapture",
            dependencies: [
                .product(name: "WebRTC", package: "WebRTC")
            ],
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
        ),
        .testTarget(
            name: "EloWindowCaptureTests",
            dependencies: ["EloWindowCapture"],
            resources: [.copy("DesktopInputVectors.json")]
        )
    ]
)
