cask "elo" do
  version "0.25.0"
  sha256 "0accd3edcfb6c0a9e0c8c601c762beb93f797cae0f6e967365a6e743c3152036"

  url "https://github.com/MisterRaindrop/ELO/releases/download/v#{version}/ELO-#{version}-arm64.dmg"
  name "ELO"
  desc "Agentic development environment for coding agents, terminals, and worktrees"
  homepage "https://github.com/MisterRaindrop/ELO"

  livecheck do
    url :url
    strategy :github_latest
  end

  auto_updates true
  depends_on arch: :arm64
  depends_on macos: ">= :ventura"

  app "ELO.app"

  zap trash: [
    "~/Library/Application Support/moshi-hub",
    "~/Library/Caches/com.misterraindrop.moshihub",
    "~/Library/Preferences/com.misterraindrop.moshihub.plist",
    "~/Library/Saved Application State/com.misterraindrop.moshihub.savedState",
  ]
end
