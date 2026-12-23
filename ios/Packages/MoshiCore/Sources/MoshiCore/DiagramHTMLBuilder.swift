import Foundation

public enum DiagramHTMLBuilder {
    public static func mermaidHTML(source: String, dark: Bool) -> String {
        let fallback = "<pre id=\"diagram-source\"><span>\(escape(source))</span></pre>"
        return document(body: fallback + "<script>" + mermaidRenderer + "</script>", dark: dark)
    }

    public static func mathHTML(source: String, dark: Bool) -> String {
        let trimmed = source.trimmingCharacters(in: .whitespacesAndNewlines)
        let delimiters = [("$$", "$$"), ("$", "$"), (#"\["#, #"\]"#), (#"\("#, #"\)"#)]
        let expression = delimiters.first {
            trimmed.count >= $0.0.count + $0.1.count && trimmed.hasPrefix($0.0) && trimmed.hasSuffix($0.1)
        }.map { trimmed.dropFirst($0.0.count).dropLast($0.1.count) } ?? trimmed[...]
        var parser = MathParser(remaining: expression)
        let math = parser.expression() ?? escape(String(expression))
        return document(body: "<div class=\"math\">\(math)</div>", dark: dark)
    }

    private static func document(body: String, dark: Bool) -> String {
        """
        <!doctype html>
        <html>
        <head>
        <meta charset="utf-8">
        <meta name="viewport" content="width=device-width, initial-scale=1">
        <meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
        <style>
        :root {
            color-scheme: \(dark ? "dark" : "light");
            --background: \(dark ? "#000000" : "#ffffff");
            --foreground: \(dark ? "#ffffff" : "#0b0b0c");
            --border: \(dark ? "#98989f" : "#8a8a8e");
            --accent: \(dark ? "#ff9a3c" : "#d9620b");
        }
        body { margin: 0; padding: 10px; background: var(--background); color: var(--foreground); }
        main { overflow-x: auto; }
        pre { margin: 0; white-space: pre-wrap; overflow-wrap: anywhere; font: 13px/1.5 ui-monospace, Menlo, monospace; }
        svg { display: block; margin-inline: auto; }
        svg text { fill: var(--foreground); font: 13px -apple-system, sans-serif; text-anchor: middle; }
        .node { fill: var(--background); stroke: var(--border); }
        .edge { fill: none; stroke: var(--accent); stroke-width: 1.5; marker-end: url(#diagram-arrow); }
        .dotted, .lifeline { stroke-dasharray: 4 3; }
        .thick { stroke-width: 3; }
        .arrow { fill: var(--accent); }
        .lifeline { stroke: var(--border); }
        .edge-label { stroke: var(--background); stroke-width: 5px; paint-order: stroke; }
        .math { width: max-content; margin: 0 auto; padding: .2em; font: 23px/1.4 "Times New Roman", Georgia, serif; white-space: nowrap; }
        .math i { font-style: italic; }
        .operator { font-size: 1.25em; padding-inline: .07em; }
        .fraction { display: inline-grid; grid-template-rows: auto auto; text-align: center; vertical-align: middle; font-size: .9em; line-height: 1.15; margin-inline: .12em; }
        .fraction > span { padding-inline: .18em; }
        .fraction > span:first-child { border-bottom: 1px solid currentColor; padding-bottom: .08em; }
        .radicand { border-top: 1px solid currentColor; padding-inline: .08em; }
        .scripts { display: inline-grid; grid-template-rows: auto auto; vertical-align: middle; line-height: 1; }
        .scripts sup, .scripts sub { font-size: .7em; }
        </style>
        </head>
        <body><main>\(body)</main></body>
        </html>
        """
    }

    private static func escape(_ text: String) -> String {
        text.replacingOccurrences(of: "&", with: "&amp;", options: .literal)
            .replacingOccurrences(of: "<", with: "&lt;", options: .literal)
            .replacingOccurrences(of: ">", with: "&gt;", options: .literal)
            .replacingOccurrences(of: "\"", with: "&quot;", options: .literal)
            .replacingOccurrences(of: "'", with: "&#39;", options: .literal)
    }

    private struct MathParser {
        var remaining: Substring

        private static let symbols: [String: String] = [
            "alpha": "α", "beta": "β", "gamma": "γ", "delta": "δ", "epsilon": "ε", "zeta": "ζ",
            "eta": "η", "theta": "θ", "iota": "ι", "kappa": "κ", "lambda": "λ", "mu": "μ",
            "nu": "ν", "xi": "ξ", "omicron": "ο", "pi": "π", "rho": "ρ", "sigma": "σ",
            "tau": "τ", "upsilon": "υ", "phi": "φ", "chi": "χ", "psi": "ψ", "omega": "ω",
            "Alpha": "Α", "Beta": "Β", "Gamma": "Γ", "Delta": "Δ", "Epsilon": "Ε", "Zeta": "Ζ",
            "Eta": "Η", "Theta": "Θ", "Iota": "Ι", "Kappa": "Κ", "Lambda": "Λ", "Mu": "Μ",
            "Nu": "Ν", "Xi": "Ξ", "Omicron": "Ο", "Pi": "Π", "Rho": "Ρ", "Sigma": "Σ",
            "Tau": "Τ", "Upsilon": "Υ", "Phi": "Φ", "Chi": "Χ", "Psi": "Ψ", "Omega": "Ω",
            "varepsilon": "ϵ", "vartheta": "ϑ", "varphi": "ϕ", "varpi": "ϖ", "varrho": "ϱ", "varsigma": "ς",
            "leq": "≤", "le": "≤", "geq": "≥", "ge": "≥", "neq": "≠", "ne": "≠",
            "times": "×", "to": "→", "rightarrow": "→", "cdot": "·", "pm": "±", "infty": "∞",
        ]

        mutating func expression(depth: Int = 0, grouped: Bool = false) -> String? {
            var result = ""
            while let first = remaining.first {
                if grouped, first == "}" {
                    remaining.removeFirst()
                    return result
                }
                if first.isWhitespace {
                    remaining = remaining.drop(while: \.isWhitespace)
                    result += " "
                    continue
                }
                guard let base = atom(depth: depth) else { return nil }
                result += base

                var superscript: String?
                var subscriptText: String?
                while let marker = remaining.drop(while: \.isWhitespace).first,
                      (marker == "^" && superscript == nil) || (marker == "_" && subscriptText == nil) {
                    let rest = remaining
                    remaining = remaining.drop(while: \.isWhitespace).dropFirst()
                    guard let value = argument(depth: depth) else {
                        remaining = rest
                        break
                    }
                    if marker == "^" { superscript = "<sup>\(value)</sup>" }
                    else { subscriptText = "<sub>\(value)</sub>" }
                }
                if let superscript, let subscriptText {
                    result += "<span class=\"scripts\">\(superscript)\(subscriptText)</span>"
                } else {
                    result += superscript ?? subscriptText ?? ""
                }
            }
            return grouped ? nil : result
        }

        private mutating func argument(depth: Int) -> String? {
            remaining = remaining.drop(while: \.isWhitespace)
            guard let first = remaining.first, first != "}", first != "^", first != "_" else { return nil }
            return atom(depth: depth + 1)
        }

        private mutating func atom(depth: Int) -> String? {
            guard depth < 32, let first = remaining.popFirst() else { return nil }
            switch first {
            case "{": return expression(depth: depth + 1, grouped: true)
            case "\\": return command(depth: depth)
            default:
                let text = escape(String(first))
                return first.isLetter ? "<i>\(text)</i>" : text
            }
        }

        private mutating func command(depth: Int) -> String {
            let name = remaining.prefix { $0.isASCII && $0.isLetter }
            guard !name.isEmpty else {
                if let next = remaining.first, "{}_$%^&# \\".contains(next) {
                    remaining.removeFirst()
                    return escape(String(next))
                }
                return "\\"
            }
            remaining = remaining.dropFirst(name.count)
            let rest = remaining
            switch name {
            case "frac":
                if let top = argument(depth: depth), let bottom = argument(depth: depth) {
                    return "<span class=\"fraction\"><span>\(top)</span><span>\(bottom)</span></span>"
                }
            case "sqrt":
                if let radicand = argument(depth: depth) {
                    return "<span class=\"root\">√<span class=\"radicand\">\(radicand)</span></span>"
                }
            case "sum": return "<span class=\"operator\">∑</span>"
            case "int": return "<span class=\"operator\">∫</span>"
            default:
                if let symbol = Self.symbols[String(name)] {
                    return symbol.first?.isLetter == true ? "<i>\(symbol)</i>" : symbol
                }
            }
            remaining = rest
            return "\\" + name
        }
    }

    private static let mermaidRenderer = #"""
    (() => {
        const fallback = document.getElementById("diagram-source");
        const source = fallback.textContent;
        if (source.length > 24000) return;
        const lines = source.split(/\r?\n/).map(line => line.trim()).filter(line => line && !line.startsWith("%%"));
        if (!lines.length || lines.length > 200) return;
        const namespace = "http://www.w3.org/2000/svg";
        const idPattern = /[\p{L}\p{N}_]+(?:-[\p{L}\p{N}_]+)*/u.source;
        const nodeID = new RegExp("^" + idPattern, "u");
        const participant = new RegExp("^participant\\s+(" + idPattern + ")(?:\\s+as\\s+(.+))?$", "u");
        const message = new RegExp("^(" + idPattern + ")\\s*(-->>|->>)\\s*(" + idPattern + ")\\s*:\\s*(.*)$", "u");

        function element(name, attributes, text) {
            const node = document.createElementNS(namespace, name);
            for (const [key, value] of Object.entries(attributes)) node.setAttribute(key, value);
            if (text !== undefined) node.textContent = text;
            return node;
        }

        function drawing(width, height, label) {
            const svg = element("svg", { width, height, viewBox: "0 0 " + width + " " + height, role: "img", "aria-label": label });
            const defs = element("defs", {});
            const arrow = element("marker", { id: "diagram-arrow", viewBox: "0 0 10 10", refX: 9, refY: 5, markerWidth: 6, markerHeight: 6, orient: "auto" });
            arrow.append(element("path", { d: "M0 0 10 5 0 10z", class: "arrow" }));
            defs.append(arrow);
            svg.append(defs, element("desc", {}, source));
            return svg;
        }

        function textWidth(label) {
            return Array.from(label).reduce((width, character) => width + (character.codePointAt(0) > 255 ? 14 : 8), 0);
        }

        function label(svg, value, x, y, kind) {
            if (value) svg.append(element("text", { x, y, class: kind }, value));
        }

        function box(svg, node) {
            const { x, y, width, height } = node;
            const left = x - width / 2, top = y - height / 2;
            if (node.shape === "{") {
                const points = [[x, top], [left + width, y], [x, top + height], [left, y]];
                svg.append(element("polygon", { points: points.map(pair => pair.join(",")).join(" "), class: "node" }));
            } else {
                svg.append(element("rect", { x: left, y: top, width, height, rx: node.shape === "(" ? 18 : 5, class: "node" }));
            }
            label(svg, node.label, x, y + 4, "node-label");
        }

        function flowStatements(body) {
            const statements = [];
            const closing = { "[": "]", "(": ")", "{": "}", "|": "|" };
            let end = "", quoted = false, start = 0;
            for (let index = 0; index < body.length; index++) {
                const character = body[index];
                if (!end) {
                    if (character === ";" || character === "\n") {
                        statements.push(body.slice(start, index).trim());
                        start = index + 1;
                    } else {
                        end = closing[character] || "";
                    }
                } else if (character === '"' && end !== "|") {
                    quoted = !quoted;
                } else if (character === end && !quoted) {
                    end = "";
                }
            }
            statements.push(body.slice(start).trim());
            return statements.filter(Boolean);
        }

        function readNode(input, nodes) {
            const id = input.match(nodeID)?.[0];
            if (!id) return null;
            let rest = input.slice(id.length).trimStart();
            const annotation = rest.match(/^(?:\[("[^"]*"|[^\]]*)\]|\(("[^"]*"|[^)]*)\)|\{("[^"]*"|[^}]*)\})/);
            if (!nodes.has(id)) nodes.set(id, { label: id, rank: 0, incoming: 0, outgoing: [] });
            const node = nodes.get(id);
            if (annotation) {
                node.shape = rest[0];
                node.label = (annotation[1] ?? annotation[2] ?? annotation[3]).trim().replace(/^"(.*)"$/s, "$1");
                rest = rest.slice(annotation[0].length).trimStart();
            }
            return { node, rest };
        }

        function flowchart(body, direction) {
            const statements = flowStatements(body);
            if (statements.length > 200) return null;
            const nodes = new Map(), edges = [];
            for (const statement of statements) {
                let current = readNode(statement, nodes);
                if (!current) return null;
                while (current.rest) {
                    const arrow = current.rest.match(/^(-->|-\.->|==>)\s*(?:\|([^|]*)\|\s*)?/);
                    if (!arrow) return null;
                    const next = readNode(current.rest.slice(arrow[0].length), nodes);
                    if (!next || edges.length >= 200) return null;
                    const edge = { from: current.node, to: next.node, kind: arrow[1], label: arrow[2] || "" };
                    edges.push(edge);
                    current.node.outgoing.push(next.node);
                    next.node.incoming++;
                    current = next;
                }
            }
            const items = Array.from(nodes.values());
            if (!items.length || items.some(node => textWidth(node.label) > 600)) return null;
            const placed = new Set();
            // Start with roots. Remaining seeds break cycles in declaration order.
            for (const seed of [...items.filter(node => !node.incoming), ...items]) {
                if (placed.has(seed)) continue;
                const queue = [seed];
                for (const node of queue) {
                    placed.add(node);
                    for (const next of node.outgoing) {
                        if (placed.has(next)) continue;
                        next.rank = Math.max(next.rank, node.rank + 1);
                        if (--next.incoming === 0) queue.push(next);
                    }
                }
            }
            const layers = [];
            for (const node of items) (layers[node.rank] ??= []).push(node);
            const horizontal = direction === "LR" || direction === "RL";
            const widest = Math.max(...items.map(node => textWidth(node.label) * (node.shape === "{" ? 2 : 1) + 26), 80);
            const edgeWidth = Math.max(0, ...edges.map(edge => textWidth(edge.label)));
            const height = 40, margin = 36;
            const primary = horizontal ? widest + Math.max(76, edgeWidth + 16) : height + 76;
            const cross = horizontal ? height + 28 : Math.max(widest, edgeWidth) + 28;
            const breadth = Math.max(...layers.map(layer => layer.length));
            for (const [depth, layer] of layers.entries()) {
                const rank = direction === "RL" ? layers.length - 1 - depth : depth;
                layer.forEach((node, index) => {
                    const along = margin + primary * (rank + .5);
                    const across = margin + cross * (index + .5 + (breadth - layer.length) / 2);
                    Object.assign(node, { x: horizontal ? along : across, y: horizontal ? across : along, width: widest, height });
                });
            }
            const along = 2 * margin + primary * layers.length;
            const across = 2 * margin + cross * breadth;
            const svg = drawing(horizontal ? along : across, horizontal ? across : along, "Mermaid flowchart");
            for (const edge of edges) flowEdge(svg, edge, horizontal);
            for (const node of items) box(svg, node);
            return svg;
        }

        function flowEdge(svg, { from, to, kind, label: caption }, horizontal) {
            const edgeClass = kind === "-.->" ? "edge dotted" : kind === "==>" ? "edge thick" : "edge";
            if (from === to) {
                const x = from.x + from.width / 2, y = from.y;
                svg.append(element("path", { d: "M" + x + " " + (y + 8) + " c35 24 35 -40 0 -23", class: edgeClass }));
                label(svg, caption, x + 18, y - 25, "edge-label");
                return;
            }
            const sideways = from.rank === to.rank ? !horizontal : horizontal;
            const axis = sideways ? "x" : "y", other = sideways ? "y" : "x";
            const size = sideways ? "width" : "height";
            const sign = Math.sign(to[axis] - from[axis]);
            const start = from[axis] + sign * from[size] / 2;
            const end = to[axis] - sign * to[size] / 2;
            const middle = (start + end) / 2;
            const point = (along, across) => (sideways ? [along, across] : [across, along]).join(" ");
            const path = "M" + point(start, from[other]) + " C" + [
                point(middle, from[other]), point(middle, to[other]), point(end, to[other])
            ].join(" ");
            svg.append(element("path", { d: path, class: edgeClass }));
            label(svg, caption, (from.x + to.x) / 2, (from.y + to.y) / 2 - 6, "edge-label");
        }

        function sequenceDiagram(statements) {
            const actors = new Map(), messages = [];
            function actor(id) {
                if (!actors.has(id)) actors.set(id, { label: id, index: actors.size, height: 36 });
                return actors.get(id);
            }
            for (const line of statements) {
                const declaration = line.match(participant);
                if (declaration) {
                    actor(declaration[1]).label = declaration[2] || declaration[1];
                    continue;
                }
                const match = line.match(message);
                if (!match) return null;
                messages.push({ from: actor(match[1]), to: actor(match[3]), dashed: match[2] === "-->>", label: match[4] });
            }
            const items = Array.from(actors.values());
            if (!items.length || items.some(node => textWidth(node.label) > 600)) return null;
            for (const node of items) node.width = Math.max(72, textWidth(node.label) + 24);
            const gap = Math.max(115, ...items.map(node => node.width + 24), ...messages.map(({ from, to, label }) =>
                from === to ? 0 : (textWidth(label) + 24) / Math.abs(from.index - to.index)));
            const left = 20 + items[0].width / 2, bottom = 70 + messages.length * 46;
            const selfWidth = Math.max(0, ...messages.filter(({ from, to }) => from === to).map(({ label }) => textWidth(label) + 30));
            const svg = drawing(Math.ceil(left + (items.length - 1) * gap + Math.max(items.at(-1).width / 2 + 20, selfWidth)), bottom + 14, "Mermaid sequence diagram");
            for (const node of items) {
                node.x = left + node.index * gap;
                node.y = 24;
                box(svg, node);
                svg.append(element("line", { x1: node.x, y1: 42, x2: node.x, y2: bottom, class: "lifeline" }));
            }
            messages.forEach(({ from, to, dashed, label: caption }, index) => {
                const y = 72 + index * 46, edgeClass = dashed ? "edge dotted" : "edge";
                if (from === to) {
                    svg.append(element("path", { d: "M" + from.x + " " + y + " h22 v16 h-22", class: edgeClass }));
                    const offset = Math.max(22, textWidth(caption) / 2 + 6);
                    label(svg, caption, from.x + offset, y - 6, "edge-label");
                } else {
                    svg.append(element("line", { x1: from.x, y1: y, x2: to.x, y2: y, class: edgeClass }));
                    label(svg, caption, (from.x + to.x) / 2, y - 6, "edge-label");
                }
            });
            return svg;
        }

        const flow = lines[0].match(/^(?:flowchart|graph)\s+(TD|TB|LR|RL)(?=\s|;|$)/i);
        let svg;
        if (flow) svg = flowchart([lines[0].slice(flow[0].length), ...lines.slice(1)].join("\n"), flow[1].toUpperCase());
        if (lines[0] === "sequenceDiagram") svg = sequenceDiagram(lines.slice(1));
        if (svg) fallback.replaceWith(svg);
    })();
    """#
}
