import MoshiCore
import Testing

struct DiagramHTMLBuilderTests {
    @Test func embedsAnOfflineMermaidRendererAndKeepsTheSourceAsFallback() {
        let flow = "flowchart LR\nA[Start] -->|next| B(End)"
        let html = DiagramHTMLBuilder.mermaidHTML(source: flow, dark: true)
        #expect(html.contains(#"<pre id="diagram-source"><span>flowchart LR"#))
        #expect(html.contains("A[Start] --&gt;|next| B(End)"))
        #expect(html.contains("createElementNS"))
        #expect(html.contains("function flowchart("))
        #expect(html.contains("function sequenceDiagram("))
        #expect(html.contains("default-src 'none'"))
        #expect(!html.contains("<script src"))
        #expect(!html.contains("<link"))
        #expect(html.contains("--background: #000000"))
        #expect(html.contains("--accent: #ff9a3c"))

        let fallback = DiagramHTMLBuilder.mermaidHTML(source: "\npie title Example\n", dark: false)
        #expect(fallback.contains("<span>\npie title Example\n</span>"))
        #expect(fallback.contains("--background: #ffffff"))
        #expect(fallback.contains("--accent: #d9620b"))
    }

    @Test func rendersNestedFractionsRootsAndScripts() {
        let html = DiagramHTMLBuilder.mathHTML(source: #"\[\frac{x_1^2}{\sqrt{\frac{\alpha}{\omega}}}\]"#, dark: false)
        #expect(html.contains(#"<span class="fraction"><span><i>x</i><span class="scripts"><sup>2</sup><sub>1</sub></span>"#))
        #expect(html.contains(#"√<span class="radicand"><span class="fraction"><span><i>α</i></span><span><i>ω</i>"#))
        #expect(html.contains("font: 23px/1.4"))
        #expect(html.contains("--background: #ffffff"))
        #expect(!html.contains("<script"))
        #expect(!html.contains(#"\frac"#))
    }

    @Test func rendersCommonOperatorsAndUnbracedArguments() {
        let html = DiagramHTMLBuilder.mathHTML(
            source: #"$$\sum_{i=0}^n \int_0^1 \beta \times \delta \leq \pi \geq \Omega \neq \phi \to \frac12$$"#,
            dark: true
        )
        for symbol in ["∑", "∫", "β", "×", "δ", "≤", "π", "≥", "Ω", "≠", "φ", "→"] {
            #expect(html.contains(symbol))
        }
        #expect(html.contains("<sup><i>n</i></sup><sub><i>i</i>=0</sub>"))
        #expect(html.contains(#"<span class="fraction"><span>1</span><span>2</span></span>"#))
        #expect(!html.contains("$$"))
        #expect(html.contains("--background: #000000"))
    }

    @Test func escapesUntrustedTextInBothDocumentsAndInMalformedMath() {
        let source = #"</span></script><img src=x onerror="failure()">&'"#
        let mermaid = DiagramHTMLBuilder.mermaidHTML(source: source, dark: false)
        #expect(mermaid.contains("&lt;/span&gt;&lt;/script&gt;&lt;img src=x onerror=&quot;failure()&quot;&gt;&amp;&#39;"))
        #expect(!mermaid.contains("<img"))

        let math = DiagramHTMLBuilder.mathHTML(source: source, dark: false)
        #expect(!math.contains("<img"))
        #expect(!math.contains("</script>"))
        #expect(math.contains("&amp;&#39;"))

        let malformed = DiagramHTMLBuilder.mathHTML(source: "{\(source)", dark: false)
        #expect(malformed.contains("{&lt;/span&gt;&lt;/script&gt;"))
        #expect(!malformed.contains("<img"))
    }
}
