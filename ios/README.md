# ELO iOS

ELO iOS is the native iPhone companion for the ELO desktop app. It connects to your Mac to manage tasks, browse files and Git changes, and open terminal sessions. It also supports Bot conversations and discussions. Pairing uses HTTPS certificate pinning, and the iPhone stores pairing credentials in Keychain.

## Build and test

Use macOS with Xcode 26, an iOS Simulator runtime for iOS 18 or later, XcodeGen, and Python 3. Run these commands from the `ios` directory.

```sh
python3 scripts/prepare-ghostty.py
swift test --package-path Packages/MoshiCore
xcodegen generate
```

Open `Moshi.xcodeproj` and select the `Moshi` scheme. To run the app unit tests from the command line, use an installed simulator as the destination.

```sh
xcodebuild -project Moshi.xcodeproj -scheme Moshi \
  -destination 'platform=iOS Simulator,name=iPhone 17 Pro' \
  -only-testing:MoshiTests test
```

## Local signing

1. From `ios`, run `cp Local.xcconfig.example Local.xcconfig`. This file is ignored by Git.
2. Replace `YOUR_APPLE_TEAM_ID` with your Apple Team ID. For unique bundle IDs, uncomment `ELO_BUNDLE_ID_PREFIX` and set your own reverse-DNS prefix. For example, `com.example.elo` gives the Debug app `com.example.elo.moshi.ios.dev` and its widget `com.example.elo.moshi.ios.dev.widgets`.
3. Run `xcodegen generate`, then open `Moshi.xcodeproj` and select the `Moshi` scheme. Xcode applies the local settings to every configuration.

Simulator builds can omit `Local.xcconfig`. XcodeGen generates a base configuration with automatic signing and the default bundle ID prefix.

Keep signing enabled for pairing tests so the app can access Keychain. When testing push notifications on a device, enable the push capability for your app ID and use provisioning profiles from your team.
