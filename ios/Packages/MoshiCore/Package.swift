// swift-tools-version: 6.0
import PackageDescription

let package = Package(
    name: "MoshiCore",
    platforms: [.iOS(.v18), .macOS(.v14)],
    products: [.library(name: "MoshiCore", targets: ["MoshiCore"])],
    targets: [
        .target(name: "MoshiCore"),
        .testTarget(name: "MoshiCoreTests", dependencies: ["MoshiCore"])
    ]
)
