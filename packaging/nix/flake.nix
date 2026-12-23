{
  description = "ELO desktop package template and development shells";

  inputs.nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";

  outputs = { nixpkgs, ... }:
    let
      systems = [ "aarch64-darwin" "x86_64-darwin" "aarch64-linux" "x86_64-linux" ];
      pkgsFor = system: import nixpkgs { inherit system; };
    in
    {
      devShells = nixpkgs.lib.genAttrs systems (system:
        let pkgs = pkgsFor system; in {
          default = pkgs.mkShell {
            nativeBuildInputs = with pkgs; [
              nodejs_24
              rustup
              go_1_26
              python312
              git
              gnumake
              pkg-config
              tmux
            ];
          };
        });

      packages.x86_64-linux.default =
        let
          pkgs = pkgsFor "x86_64-linux";
          # REPLACE_ON_RELEASE with an available Linux AppImage version and its SHA256.
          version = "0.25.0";
        in
        pkgs.appimageTools.wrapType2 {
          pname = "elo-desktop";
          inherit version;
          src = pkgs.fetchurl {
            url = "https://github.com/MisterRaindrop/ELO/releases/download/v${version}/ELO-${version}-x64.AppImage";
            hash = pkgs.lib.fakeHash; # REPLACE_ON_RELEASE
          };
          meta = {
            description = "Workspace for AI coding agents, terminals, and remote sessions";
            homepage = "https://github.com/MisterRaindrop/ELO";
            license = pkgs.lib.licenses.asl20;
            mainProgram = "elo-desktop";
            platforms = [ "x86_64-linux" ];
          };
        };
    };
}
