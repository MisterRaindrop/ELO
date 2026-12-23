cask "elo" do
  # REPLACE_ON_RELEASE with the published version and SHA256 of the arm64 DMG.
  version "0.25.0"
  sha256 "0000000000000000000000000000000000000000000000000000000000000000" # REPLACE_ON_RELEASE

  url "https://github.com/MisterRaindrop/ELO/releases/download/v#{version}/ELO-#{version}-arm64.dmg"
  name "ELO"
  desc "Workspace for AI coding agents, terminals, and remote sessions"
  homepage "https://github.com/MisterRaindrop/ELO"

  depends_on arch: :arm64
  depends_on macos: ">= :ventura"

  app "ELO.app"
end
