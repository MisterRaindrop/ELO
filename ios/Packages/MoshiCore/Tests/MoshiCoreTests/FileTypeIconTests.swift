import MoshiCore
import Testing

struct FileTypeIconTests {
    @Test(arguments: [
        ("/workspace/App.SWIFT", FileTypeIconKind.swift), ("types.d.ts", .typescript), ("index.mjs", .javascript),
        (#"C:\repo\Screen.TSX"#, .react), ("Screen.jsx", .react), ("lib.rs", .rust), ("main.go", .go), ("types.pyi", .python),
        ("core.hpp", .cCpp), ("settings.jsonc", .json), ("pipeline.YML", .yaml), ("Cargo.toml", .toml), ("README", .markdown),
        (".bashrc", .shell), ("Dockerfile.dev", .docker), ("compose.yaml", .docker), (".gitignore", .git),
        ("page.html", .html), ("theme.scss", .css), ("query.sql", .sql), ("photo.SVG", .image), ("bundle.tar.gz", .archive),
        ("pnpm-lock.yaml", .lock), ("package-lock.json", .lock), ("Package.resolved", .lock), ("module.wasm", .binary),
        (".env.local", .config), ("workspace.xcconfig", .config), ("notes.txt", .plain), ("directory.swift/", .plain), ("", .plain),
    ])
    func classifiesNamesAndPaths(path: String, expected: FileTypeIconKind) {
        let kind = FileTypeIconKind(path: path)
        #expect(kind == expected)
        #expect(!kind.sfSymbol.isEmpty)
        if let badge = kind.badgeText { #expect((1...3).contains(badge.count)) }
    }

    @Test func exposesBadgeSymbolAndTone() {
        #expect(FileTypeIconKind.swift.badgeText == "SW")
        #expect(FileTypeIconKind.swift.tone == .orange)
        #expect(FileTypeIconKind.typescript.badgeText == "TS")
        #expect(FileTypeIconKind.typescript.tone == .blue)
        #expect(FileTypeIconKind.image.sfSymbol == "photo")
        #expect(FileTypeIconKind.plain.badgeText == nil)
        #expect(FileTypeIconKind.plain.tone == .neutral)
    }
}
