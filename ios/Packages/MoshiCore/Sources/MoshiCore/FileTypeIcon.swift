public enum FileTypeTone: String, Equatable, Sendable {
    case neutral, orange, blue, yellow, cyan, green, purple, pink, red
}

public enum FileTypeIconKind: String, Equatable, Sendable {
    case swift, typescript, javascript, react, rust, go, python, cCpp, json, yaml, toml
    case markdown, shell, docker, git, html, css, sql, image, archive, lock, binary, config, plain

    public init(path: String) {
        let name = path.split(omittingEmptySubsequences: false, whereSeparator: { $0 == "/" || $0 == "\\" })
            .last?.lowercased() ?? ""
        switch name {
        case "package-lock.json", "npm-shrinkwrap.json", "pnpm-lock.yaml", "cargo.lock", "yarn.lock",
             "bun.lock", "bun.lockb", "composer.lock", "gemfile.lock", "package.resolved", "go.sum":
            self = .lock
        case "dockerfile", "containerfile", ".dockerignore", "compose.yml", "compose.yaml", "docker-compose.yml", "docker-compose.yaml":
            self = .docker
        case ".git", ".gitignore", ".gitattributes", ".gitmodules", ".gitconfig", "gitignore":
            self = .git
        case ".bashrc", ".bash_profile", ".zshrc", ".zprofile", ".profile":
            self = .shell
        case "readme", "changelog", "license", "copying":
            self = .markdown
        case ".env", ".editorconfig", ".npmrc", ".yarnrc", "makefile", "gnumakefile", "justfile":
            self = .config
        case _ where name.hasPrefix("dockerfile.") || name.hasPrefix("containerfile."):
            self = .docker
        case _ where name.hasPrefix(".env."):
            self = .config
        default:
            let ext = name.lastIndex(of: ".").map { name[name.index(after: $0)...] } ?? ""
            self = switch ext {
            case "swift": .swift
            case "ts", "mts", "cts": .typescript
            case "js", "mjs", "cjs": .javascript
            case "tsx", "jsx": .react
            case "rs": .rust
            case "go": .go
            case "py", "pyi", "pyw": .python
            case "c", "h", "cc", "cpp", "cxx", "hh", "hpp", "hxx", "m", "mm": .cCpp
            case "json", "jsonc", "jsonl", "ndjson": .json
            case "yaml", "yml": .yaml
            case "toml": .toml
            case "md", "mdx", "markdown", "rst": .markdown
            case "sh", "bash", "zsh", "fish", "ksh", "ps1": .shell
            case "html", "htm", "xhtml": .html
            case "css", "scss", "sass", "less": .css
            case "sql": .sql
            case "png", "jpg", "jpeg", "gif", "svg", "webp", "heic", "avif", "ico", "bmp", "tif", "tiff", "icns": .image
            case "zip", "tar", "gz", "tgz", "bz2", "xz", "7z", "rar", "zst": .archive
            case "lock": .lock
            case "bin", "exe", "dll", "so", "dylib", "a", "o", "wasm", "class", "dmg", "apk", "ipa": .binary
            case "cfg", "conf", "config", "ini", "plist", "properties", "xcconfig": .config
            default: .plain
            }
        }
    }

    public var sfSymbol: String {
        switch self {
        case .swift: "swift"
        case .shell: "terminal"
        case .docker: "shippingbox"
        case .git: "arrow.triangle.branch"
        case .sql: "cylinder"
        case .image: "photo"
        case .archive: "doc.zipper"
        case .lock: "lock.doc"
        case .binary: "doc.badge.gearshape"
        case .config: "gearshape"
        case .markdown, .plain: "doc.text"
        default: "chevron.left.forwardslash.chevron.right"
        }
    }

    public var badgeText: String? {
        switch self {
        case .swift: "SW"
        case .typescript: "TS"
        case .javascript: "JS"
        case .react: "JSX"
        case .rust: "RS"
        case .go: "GO"
        case .python: "PY"
        case .cCpp: "C++"
        case .json: "JSN"
        case .yaml: "YML"
        case .toml: "TML"
        case .markdown: "MD"
        case .shell: "SH"
        case .docker: "DKR"
        case .git: "GIT"
        case .html: "HTM"
        case .css: "CSS"
        case .sql: "SQL"
        case .config: "CFG"
        case .image, .archive, .lock, .binary, .plain: nil
        }
    }

    public var tone: FileTypeTone {
        switch self {
        case .swift, .rust, .html, .git: .orange
        case .typescript, .python, .docker, .css: .blue
        case .javascript, .json: .yellow
        case .react, .go: .cyan
        case .shell: .green
        case .cCpp, .sql: .purple
        case .image: .pink
        case .yaml: .red
        case .toml, .markdown, .archive, .lock, .binary, .config, .plain: .neutral
        }
    }
}
