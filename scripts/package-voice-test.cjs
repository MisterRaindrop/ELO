const { build, Platform, Arch } = require("electron-builder");
const { join } = require("node:path");
const metadata = require("../package.json");

const version = process.argv[2] || "0.8.0-voice-test.1";
if (!/^\d+\.\d+\.\d+-voice-test\.\d+$/.test(version)) {
  throw new Error("Expected a version such as 0.8.0-voice-test.1");
}

build({
  projectDir: join(__dirname, ".."),
  targets: Platform.MAC.createTarget(["dmg", "zip"], Arch.arm64),
  publish: "never",
  config: {
    ...metadata.build,
    appId: "com.misterraindrop.moshihub.voicetest",
    productName: "ELO Voice Test",
    artifactName: "ELO-Voice-Test-${version}-${arch}.${ext}",
    extraMetadata: { version },
    electronDist: "node_modules/electron/dist",
    extraResources: [
      ...metadata.build.extraResources,
      { from: "services/livekit-voice", to: "livekit-voice", filter: ["*.py", "pyproject.toml", "uv.lock", "README.md"] },
    ],
    directories: { ...metadata.build.directories, output: `release/voice-test-${version}` },
    dmg: { ...metadata.build.dmg, title: `ELO Voice Test ${version}` },
    publish: null,
  },
}).catch((error) => { console.error(error); process.exit(1); });
