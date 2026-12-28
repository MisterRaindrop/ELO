# Third-Party Notices

These notices cover ELO (https://github.com/MisterRaindrop/ELO, formerly Moshi Hub). See [LICENSE](LICENSE) and [NOTICE](NOTICE) for the repository license and top-level attribution notices.

Weekly Bot memory upkeep and its settings adapt Orca's scheduler/idle gating and upkeep controls (MIT License, Copyright (c) 2026 Lovecast Inc.).
ELO adapts Orca's existing-profile resume-on-restart default preservation in src/main/core/database.ts (MIT License, Copyright (c) 2026 Lovecast Inc.).

## Floating workspace

Orca — https://github.com/stablyai/orca — MIT License.
Copyright (c) 2026 Lovecast Inc. The full MIT terms below apply.
ELO adapts the floating panel's geometry, visibility persistence, local tab and
split workspace behavior, shortcut arbitration, settings, directory picker and
trust normalization, Markdown scratch storage, and isolated browser guest
lifecycle. ELO uses its own IPC contracts, storage namespaces, daemon terminal
runtime and WebContentsView host.
The floating workspace UI also adapts Orca's single-row panel surface, compact empty-state actions, tab navigation and menus, launcher keep-clear rules, resize lanes and focus lifecycle (MIT, Copyright (c) 2026 Lovecast Inc.).

ELO includes terminal color palettes derived from the following projects.

- Tokyo Night — https://github.com/tokyo-night/tokyo-night-vscode-theme
  Copyright (c) 2018-present Enkia
- Catppuccin — https://github.com/catppuccin/catppuccin
  Copyright (c) 2021 Catppuccin
- Solarized — https://github.com/altercation/solarized
  Copyright (c) 2011 Ethan Schoonover
- Gruvbox — https://github.com/morhetz/gruvbox
  Created by Pavel Pertsev (morhetz); the upstream project declares the palette
  under the MIT/X11 license.

The following MIT license terms apply to these palettes:

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.

## V5 local speech analysis

HeadAudio — https://github.com/met4citizen/HeadAudio
Copyright (c) 2025 Mika Suominen. MIT License, with the full MIT terms above.
ELO includes the unmodified audio worklet and pretrained viseme model
from commit d3af5f9ff86ab6b2b1913d411a4e1922ec101953. Its local audio playback,
model reader and event scheduling are implemented by
ELO. HeadAudio's pretrained English model is used experimentally for
Chinese speech; recognition accuracy varies.

## Bundled renderer dependencies

ELO distributes these components in `out/renderer`. The full MIT terms
above apply to the MIT-licensed entries. The bundled `LICENSE` contains the
full Apache-2.0 terms.

- `react` and `react-dom` 19.3.1 — MIT License. Copyright (c) Meta Platforms,
  Inc. and affiliates. [React](https://github.com/facebook/react).
- `monaco-editor` 0.58.0 — MIT License. Copyright (c) 2016 - present Microsoft
  Corporation.
  Monaco includes the Node.js path library (MIT, copyright Joyent, Inc. and
  other Node contributors), Marked 14.0.0 (MIT, copyright (c) 2011-2024,
  Christopher Jeffrey), and the TypeScript language service (Apache-2.0,
  copyright (c) Microsoft Corporation).
  The bundled Codicons icon font is attributed to Microsoft and contributors
  under CC BY 4.0. [Monaco Editor](https://github.com/microsoft/monaco-editor),
  [Codicons](https://github.com/microsoft/vscode-codicons),
  [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/).
- `mermaid` 11.17.2 — MIT License. Copyright (c) 2014 - 2022 Knut Sveidqvist.
  ELO renders Mermaid diagrams in discussion replies.
  [Mermaid](https://github.com/mermaid-js/mermaid).
- `dompurify` 3.5.1 — Apache-2.0 or MPL-2.0. Copyright (c) Cure53 and other
  contributors. [Apache-2.0 terms](https://github.com/cure53/DOMPurify/blob/3.5.1/LICENSE),
  [MPL-2.0 terms](https://github.com/cure53/DOMPurify/blob/3.5.1/LICENSE-MPL).
- `cytoscape` 3.34.3 — MIT License. Copyright (c) 2016-2026, The Cytoscape
  Consortium. [Cytoscape.js](https://github.com/cytoscape/cytoscape.js).
- `katex` 0.16.47 — MIT License. Copyright (c) 2013-2020 Khan Academy and
  other contributors. [KaTeX](https://github.com/KaTeX/KaTeX).
- `livekit-client` 2.22.3 — Apache-2.0. The package credits LiveKit as its
  author. [LiveKit Client](https://github.com/livekit/client-sdk-js).
- `react-markdown` 10.1.0 — MIT License. Copyright (c) Espen Hovlandsdal.
  [react-markdown](https://github.com/remarkjs/react-markdown).
- `remark-gfm` 4.0.1 — MIT License. Copyright (c) Titus Wormer
  <tituswormer@gmail.com>. [remark-gfm](https://github.com/remarkjs/remark-gfm).
- The renderer add-ons use the MIT License. [xterm.js](https://github.com/xtermjs/xterm.js).
  - `@xterm/addon-fit` 0.10.0 — Copyright (c) 2019, The xterm.js authors.
  - `@xterm/addon-image` 0.8.0 — Copyright (c) 2019, 2020, 2021, 2022, 2023
    The xterm.js authors.
  - `@xterm/addon-ligatures` 0.9.0 — Copyright (c) 2018 The xterm.js authors,
    as credited in the package source.
  - `@xterm/addon-search` 0.15.0 — Copyright (c) 2017, The xterm.js authors.
  - `@xterm/addon-webgl` 0.18.0 — Copyright (c) 2018, The xterm.js authors.

### Additional MIT-licensed renderer dependencies

- `@braintree/sanitize-url` — Copyright (c) 2017 Braintree.
- `@iconify/utils` — Copyright (c) 2021-PRESENT Vjacheslav Trushkin.
- `@mermaid-js/parser` — Copyright (c) 2023 Yokozuna59.
- `@upsetjs/venn.js` — Copyright (c) 2013 Ben Frederickson and copyright
  (c) 2021 Samuel Gratzl.
- `cose-base` — Copyright (c) 2019 - present, iVis@Bilkent.
- `cytoscape-cose-bilkent` — Copyright (c) 2016-2018, The Cytoscape Consortium.
- `cytoscape-fcose` — Copyright (c) 2018 - present, iVis-at-Bilkent.
- `dagre-d3-es` — Copyright (c) 2022-2024 Thibaut Lassalle, David Newell,
  Alois Klink, Sidharth Vinod and dagre-es contributors.
- `dayjs` — Copyright (c) 2018-present, iamkun.
- `es-toolkit` — Copyright (c) 2024 Viva Republica, Inc. and copyright OpenJS
  Foundation and other contributors. [OpenJS Foundation](https://openjsf.org/).
- `extend` — Copyright (c) 2014 Stefan Thomas.
- `fastdom` — Copyright (c) 2016 Wilson Page <wilsonpage@me.com>.
- `inline-style-parser` — Copyright (c) 2012 TJ Holowaychuk <tj@vision-media.ca>.
- `escape-string-regexp` and `is-plain-obj` — Copyright (c) Sindre Sorhus
  <sindresorhus@gmail.com>.
- `khroma` — Copyright (c) 2019-present Fabio Spampinato, Andrew Maney.
- `layout-base` — Copyright (c) 2019 iVis@Bilkent.
- `lodash-es` — Copyright OpenJS Foundation and other contributors.
  [OpenJS Foundation](https://openjsf.org/).
- `marked` 16.4.2 — Copyright (c) 2018+ MarkedJS, copyright (c) 2011-2018
  Christopher Jeffrey, and copyright © 2004 John Gruber.
- `roughjs` — Copyright (c) 2019 Preet Shihn.
- `scheduler` — Copyright (c) Meta Platforms, Inc. and affiliates.
- `style-to-js` and `style-to-object` — Copyright (c) 2020 and 2017,
  respectively, Menglin "Mark" Xu <mark@remarkablemark.org>.
- `stylis` — Copyright (c) 2016-present Sultan Tarimo.
- `ts-dedent` — Copyright (c) 2018 Tamino Martinius.
- `uuid` — Copyright (c) 2010-2020 Robert Kieffer and other contributors.

The JavaScript published by these packages also includes the following
MIT-licensed code.

- `mermaid` includes `js-yaml`, copyright (c) 2011-2015 Vitaly Puzrin.
- `dompurify` includes Babel's regenerator runtime, copyright (c) 2014-present
  Facebook, Inc.
- `@mermaid-js/parser` includes `chevrotain-allstar`, copyright 2022 TypeFox
  GmbH, and `langium`, copyright 2021-2024 TypeFox GmbH and copyright 2025
  Y. Daveluy. It includes `path-browserify`, copyright Joyent, Inc. and
  other Node contributors, and `vscode-jsonrpc`, `vscode-languageserver-protocol`,
  `vscode-languageserver-textdocument`, and `vscode-languageserver-types`,
  copyright (c) Microsoft Corporation, with notices crediting TypeFox,
  Microsoft and others in the protocol code.
- `@xterm/addon-image` includes `inwasm`, copyright Joerg Breitbart,
  `sixel`, copyright (c) 2019, 2021 Joerg Breitbart, and
  `xterm-wasm-parts`, copyright (c) 2023 The xterm.js authors.
  [inwasm license](https://github.com/jerch/inwasm/blob/master/LICENSE).
- `@xterm/addon-ligatures` includes `font-finder`, `font-ligatures`,
  `get-system-fonts`, and `promise-stream-reader`, copyright (c) 2018
  Jeffrey Principe, as well as `opentype.js`, copyright (c) 2017
  Frederik De Bleser, and `tiny-inflate`, copyright (c) 2015-present Devon Govett.
- `livekit-client` includes `events`, copyright Joyent, Inc. and other Node
  contributors, and `loglevel`, copyright (c) 2013 Tim Perry. It also includes
  `sdp`, copyright (c) 2017 Philipp Hancke, `sdp-transform`, copyright (c)
  2013 Eirik Albrigtsen, `jose`, copyright (c) 2018 Filip Skokan, and
  `machina` under MIT, copyright (c) 2011-2023 Jim Cowart, including code
  derived from Backbone, copyright (c) 2010-2012 Jeremy Ashkenas, DocumentCloud.
  Its debounce utility credits copyright (c) 2017 Jakub Chodorowicz.

The following components credit Titus Wormer <tituswormer@gmail.com>.

- Copyright (c) 2014 — `remark-parse`.
- Copyright (c) 2015 — `bail`, `ccount`, `longest-streak`,
  `mdast-util-to-string`, `trim-lines`, `unified`, `unist-util-is`,
  `unist-util-position`, `unist-util-visit`, and `vfile`.
- Copyright (c) 2016 — `comma-separated-tokens`, `hast-util-whitespace`,
  `mdast-util-to-hast`, `space-separated-tokens`, `trough`,
  `unist-util-stringify-position`, and `unist-util-visit-parents`.
- Copyright (c) 2017 — `mdast-util-phrasing`, also copyright (c) 2017
  Victor Felder <victor@draft.li>.
- Copyright (c) 2020 — `estree-util-is-identifier-name`,
  `mdast-util-gfm-autolink-literal`, `mdast-util-gfm-table`,
  `mdast-util-gfm-task-list-item`, `micromark-extension-gfm`,
  `micromark-extension-gfm-autolink-literal`,
  `micromark-extension-gfm-strikethrough`, and
  `micromark-extension-gfm-task-list-item`.
- Copyright (c) 2021 — `micromark-extension-gfm-footnote`.
- Copyright (c) 2023 — `devlop`.
- Copyright (c) Titus Wormer — `decode-named-character-reference`,
  `hast-util-to-jsx-runtime`, `html-url-attributes`, `markdown-table`,
  `mdast-util-find-and-replace`, `mdast-util-from-markdown`, `mdast-util-gfm`,
  `mdast-util-gfm-footnote`, `mdast-util-gfm-strikethrough`,
  `mdast-util-to-markdown`, `micromark`, `micromark-core-commonmark`,
  `micromark-extension-gfm-table`, `micromark-factory-destination`,
  `micromark-factory-label`, `micromark-factory-space`, `micromark-factory-title`,
  `micromark-factory-whitespace`, `micromark-util-character`,
  `micromark-util-chunked`, `micromark-util-classify-character`,
  `micromark-util-combine-extensions`, `micromark-util-decode-numeric-character-reference`,
  `micromark-util-decode-string`, `micromark-util-edit-map`,
  `micromark-util-html-tag-name`, `micromark-util-normalize-identifier`,
  `micromark-util-resolve-all`, `micromark-util-sanitize-uri`,
  `micromark-util-subtokenize`, `property-information`, `remark-rehype`,
  and `vfile-message`.

### ISC-licensed renderer dependencies

- `@ungap/structured-clone` — Copyright (c) 2021, Andrea Giammarchi, @WebReflection.
- Copyright 2010-2021 Mike Bostock — `d3-axis`, `d3-dispatch`, `d3-hierarchy`,
  `d3-interpolate`, `d3-scale`, `d3-selection`, `d3-time-format`, `d3-timer`,
  `d3-transition`, and `d3-zoom`.
- Copyright 2010-2022 Mike Bostock — `d3-color`, `d3-shape` 3.2.0, and `d3-time`.
- Copyright 2010-2023 Mike Bostock — `d3-array` 3.2.4.
- Copyright 2010-2024 Mike Bostock — `d3-scale-chromatic`. Its ColorBrewer
  color schemes use Apache-2.0, copyright 2002 Cynthia Brewer, Mark Harrower,
  and The Pennsylvania State University.
- Copyright 2010-2026 Mike Bostock — `d3-format`.
- Copyright 2015-2022 Mike Bostock — `d3-path` 3.1.0.
- Copyright 2021 Mike Bostock — `internmap`.
- `lru-cache` 5.1.1 and `yallist` 3.1.1, bundled in `@xterm/addon-ligatures`
  — Copyright (c) Isaac Z. Schlueter and Contributors.

Permission to use, copy, modify, and/or distribute this software for any
purpose with or without fee is hereby granted, provided that the above
copyright notice and this permission notice appear in all copies.

THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES WITH
REGARD TO THIS SOFTWARE INCLUDING ALL IMPLIED WARRANTIES OF MERCHANTABILITY
AND FITNESS. IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR ANY SPECIAL, DIRECT,
INDIRECT, OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES WHATSOEVER RESULTING FROM
LOSS OF USE, DATA OR PROFITS, WHETHER IN AN ACTION OF CONTRACT, NEGLIGENCE OR
OTHER TORTIOUS ACTION, ARISING OUT OF OR IN CONNECTION WITH THE USE OR
PERFORMANCE OF THIS SOFTWARE.

### BSD-3-Clause renderer dependencies

- `d3-array` 2.12.1 — Copyright 2010-2020 Mike Bostock.
- `d3-ease` — Copyright 2010-2021 Mike Bostock and copyright 2001 Robert Penner.
- `d3-path` 1.0.9 — Copyright 2015-2016 Mike Bostock.
- `d3-sankey` — Copyright 2015, Mike Bostock.
- `d3-shape` 1.3.7 — Copyright 2010-2015 Mike Bostock.
- `webrtc-adapter` 9.0.6, bundled in `livekit-client` — Copyright (c) 2014,
  The WebRTC project authors, and copyright (c) 2018, The adapter.js project
  authors. The endorsement restriction below names Google and its contributors.
- The Google Protocol Buffers varint code in `@bufbuild/protobuf` 1.10.1,
  bundled in `livekit-client` — Copyright 2008 Google Inc. The endorsement
  restriction below names Google Inc. and its contributors.

All rights reserved.

Redistribution and use in source and binary forms, with or without modification,
are permitted provided that the following conditions are met:

- Redistributions of source code must retain the above copyright notice, this
  list of conditions and the following disclaimer.
- Redistributions in binary form must reproduce the above copyright notice,
  this list of conditions and the following disclaimer in the documentation
  and/or other materials provided with the distribution.
- Neither the name of the author nor the names of contributors may be used to
  endorse or promote products derived from this software without specific prior
  written permission.

THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS "AS IS" AND
ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE IMPLIED
WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE ARE
DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT OWNER OR CONTRIBUTORS BE LIABLE FOR
ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR CONSEQUENTIAL DAMAGES
(INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR SERVICES;
LOSS OF USE, DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER CAUSED AND ON
ANY THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY, OR TORT
(INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE OF THIS
SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.

### Additional Apache-2.0 renderer dependencies

- `@mermaid-js/parser` includes Chevrotain and its `@chevrotain/gast`,
  `@chevrotain/regexp-to-ast`, and `@chevrotain/utils` packages. Copyright (c)
  2021 the original author or authors from the Chevrotain project. Copyright (c)
  2015-2020 SAP SE or an SAP affiliate company.
  [Chevrotain NOTICE](https://github.com/Chevrotain/chevrotain/blob/master/NOTICE.txt).
- `livekit-client` includes LiveKit's `@livekit/mutex` and the Apache-2.0
  portions of `@bufbuild/protobuf` 1.10.1, copyright 2021-2024 Buf Technologies,
  Inc. The Protobuf package also contains BSD-3-Clause code credited above.

## Coding agent interoperability

ELO's structured Claude Code chat integrates `@anthropic-ai/claude-agent-sdk`
0.3.355 (the JavaScript/TypeScript protocol wrapper only, resolved in
`package-lock.json`), which is governed by Anthropic's Commercial Terms of
Service rather than an OSI-approved open-source license. See the upstream
[Claude Agent SDK license](https://github.com/anthropics/claude-agent-sdk-typescript/blob/main/LICENSE.md).

ELO's packaged distribution excludes all platform-specific
`@anthropic-ai/claude-agent-sdk-*` native binary subpackages (`darwin-arm64`,
`darwin-x64`, `linux-arm64`, `linux-arm64-musl`, `linux-x64`,
`linux-x64-musl`, `win32-arm64`, and `win32-x64`) and excludes
`@anthropic-ai/sdk` (configured in `package.json` and verified by
`scripts/audit-package.cjs`).

Users install and authenticate the upstream `claude` CLI separately on their
own machines. Users can also run Claude Code purely as a terminal CLI inside
ELO without using the structured chat integration.

## Desktop runtime

[Electron](https://github.com/electron/electron) 44.12.0 ships with its MIT
license and the Electron and Chromium third-party notices. These cover
embedded components such as Chromium and the media libraries. The table below
lists the core npm dependencies in the desktop bundle and the xterm.js
variants used by the Node.js daemon. Versions come from `package-lock.json`.
The MIT text above and the repository's [Apache-2.0 license](LICENSE) apply
where indicated.

| Package | Version | License and attribution |
| --- | --- | --- |
| `@modelcontextprotocol/sdk` | 1.32.1 | MIT. Copyright (c) 2024 Anthropic, PBC. [MCP TypeScript SDK](https://github.com/modelcontextprotocol/typescript-sdk). |
| `@noble/ciphers` | 2.4.0 | MIT. Copyright (c) 2022 Paul Miller and copyright (c) 2016 Thomas Pornin. [noble-ciphers](https://github.com/paulmillr/noble-ciphers). |
| `@noble/curves` | 2.4.0 | MIT. Copyright (c) 2022 Paul Miller. [noble-curves](https://github.com/paulmillr/noble-curves). |
| `@xterm/xterm` and `@xterm/headless` | 5.5.0 | MIT. Copyright (c) 2017–2019 the xterm.js authors, (c) 2014–2016 SourceLair Private Company, and (c) 2012–2013 Christopher Jeffrey. [xterm.js](https://github.com/xtermjs/xterm.js). |
| `@xterm/addon-serialize` | 0.13.0 | MIT. The xterm.js authors. [xterm.js](https://github.com/xtermjs/xterm.js). |
| `@xterm/headless-daemon` (alias of `@xterm/headless`) | 6.1.0-beta.334 | MIT. The xterm.js authors. [xterm.js](https://github.com/xtermjs/xterm.js). |
| `@xterm/addon-serialize-daemon` (alias of `@xterm/addon-serialize`) | 0.15.0-beta.330 | MIT. The xterm.js authors. This copy includes the Orca patch credited below. |
| `electron-updater` | 6.8.11 | MIT. Copyright (c) 2015 Loopline Systems. [electron-builder](https://github.com/electron-userland/electron-builder). |
| `builder-util-runtime` | 9.7.0 | MIT. Copyright (c) 2015 Loopline Systems. [electron-builder](https://github.com/electron-userland/electron-builder). |
| `livekit-server-sdk` | 2.19.1 | Apache-2.0. LiveKit and contributors. [LiveKit Node SDKs](https://github.com/livekit/node-sdks). |
| `node-pty` | 1.1.0 | MIT. Copyright (c) 2012–2015 Christopher Jeffrey. [node-pty](https://github.com/microsoft/node-pty). |
| `tldts` | 6.1.86 | MIT. Copyright (c) 2017 Thomas Parisot, 2018 Rémi Berson. [tldts](https://github.com/remusao/tldts). |
| `ws` | 8.23.1 | MIT. Copyright (c) 2011 Einar Otto Stangvik, (c) 2013 Arnout Kazemier and contributors, and (c) 2016 Luigi Pinca and contributors. [ws](https://github.com/websockets/ws). |
| `zod` | 4.6.7 | MIT. Copyright (c) 2025 Colin McDonnell. [Zod](https://github.com/colinhacks/zod). |

For release verification, retain Electron and Chromium's upstream license
files and third-party notices. Match notices and any applicable source or
relinking obligations to the media libraries in the exact Electron build.
Check separately downloaded voice models against the terms for the exact
weights before redistributing them.

## iOS simulator preview

Expo serve-sim 0.10.2 — https://github.com/expo/serve-sim — Apache-2.0.
The verified native capture/HID addon and its required framework are included
under `Resources/simulator-preview`. Upstream LICENSE, NOTICE and the framework's
LICENSE.webrtc remain there. ELO provides the scoped loopback helper and iOS preview transport.
The package URL and SHA512 are recorded in `scripts/prepare-simulator-preview.py`.

## Local voice runtime

The macOS app bundle includes, under `Resources/qwen-runtime` and
`Resources/local-voice`, with their upstream license files in
`Resources/local-voice/licenses`:

- [Astral uv](https://github.com/astral-sh/uv) is available under Apache-2.0
  or MIT. Both license files travel with the binary.
- [LiveKit Server](https://github.com/livekit/livekit) is available under
  Apache-2.0. The macOS binary comes from Homebrew and its LICENSE and NOTICE
  travel with it. The server and client SDKs are credited under
  [Desktop runtime](#desktop-runtime) and
  [Bundled renderer dependencies](#bundled-renderer-dependencies).

`build/runtime/manifest.json` records the exact binary versions, version output
and SHA-256 for the selected `uv` and `livekit-server` build inputs. The copy at
`Resources/local-voice/livekit-voice/runtime-manifest.json` identifies the build
inputs for that app. macOS code signing can change the bytes of the shipped
executables.

Downloaded only after the user clicks the local voice deploy button, into the
app's own data directory, and not bundled: Python 3.10 (python-build-standalone,
via uv), the Python packages pinned in `services/qwen-voice/requirements.txt`
and `services/livekit-voice/uv.lock`, the Qwen3-TTS and Whisper model weights
from Hugging Face, Ollama 0.40.9 (MIT, https://github.com/ollama/ollama, checked
against its published sha256) unless an Ollama is already running, and the
Ollama model the user's settings name.

## Remote daemon runtime

ELO's default Node.js daemon bundle for remote Linux hosts ships the official
[Node.js 24.22.3 Linux runtime](https://nodejs.org/dist/v24.22.3/) (MIT and
third-party licenses) and [node-pty](https://github.com/microsoft/node-pty)
1.1.0 (MIT), compiled against node-addon-api 7.1.1 (MIT). The Node.js and node-pty
LICENSE files travel in their respective tarballs. The bundled
`Resources/remote-daemon/manifest.json` records the versions and archive hashes
for each architecture.

## Rust workspace crates

The Rust workspace (`Cargo.toml`) builds ELO's local and static Linux remote
terminal daemon (`moshi-daemon`), relay uplink (`elo-uplink`), core service
(`elo-core`), CLI (`elo-cli`), and supporting `elo-*` workspace crates (20
workspace crates in total, all licensed under Apache-2.0). This inventory
lists all 301 third-party crates resolved in `Cargo.lock` (excluding the 20
internal workspace crates), including build-time and target-specific crates.
Windows bindings and import libraries apply to the experimental Windows build.
The versioned crate links identify the upstream sources and their license
files. License expressions describe the terms declared by each crate.

Key license and attribution notes across the Rust workspace:

- **`option-ext` 0.2.0 (`MPL-2.0`)**: Included transitively via `dirs` /
  `dirs-sys` and licensed under the Mozilla Public License 2.0
  ([MPL-2.0 terms](https://www.mozilla.org/en-US/MPL/2.0/)). Copyright (c)
  Simon Ochsenreither. ELO uses `option-ext` unmodified; its source code is
  available upstream at [`https://github.com/ozzi-/option-ext`](https://github.com/ozzi-/option-ext)
  (also referenced in crate metadata as [`https://github.com/soc/option-ext`](https://github.com/soc/option-ext))
  and on [crates.io](https://crates.io/crates/option-ext/0.2.0). Under
  MPL-2.0 §3.3, ELO combines unmodified MPL-2.0 files into this Apache-2.0
  Larger Work while preserving MPL-2.0 terms and source availability for
  `option-ext`.
- **`r-efi` 5.3.0 and 6.0.0 (`MIT OR Apache-2.0 OR LGPL-2.1-or-later`)**:
  Triple-licensed upstream ([`r-efi`](https://github.com/r-efi/r-efi)); ELO
  selects the permissive **Apache-2.0** or **MIT** license options (not
  LGPL-2.1-or-later).
- **`alacritty_terminal` 0.26.0 (`Apache-2.0`)**: Comes from the Alacritty
  project under Apache-2.0.
- **`rustix`, `rustix-openpty`, and `linux-raw-sys`**: Offer MIT, Apache-2.0,
  or Apache-2.0 with the LLVM exception. Their versioned sources carry the
  corresponding license files and copyright notices.
- **BSD-3-Clause crates**: `subtle` 2.6.1 (copyright (c) 2016–2017 Isis Agora
  Lovecruft and Henry de Valence, and copyright (c) 2016–2024 Isis Agora
  Lovecruft; [crate license](https://docs.rs/crate/subtle/2.6.1/source/LICENSE)),
  `curve25519-dalek` 4.1.3 (copyright (c) 2016–2021 Isis Agora Lovecruft and
  Henry de Valence), and the BSD-3-Clause `httprouter` portions of `matchit`
  0.8.4 (copyright (c) 2013 Julien Schmidt; MIT portions copyright (c) 2022
  Ibraheem Ahmed). The BSD-3-Clause terms reproduced earlier in this file
  apply.
- **ISC and BoringSSL cryptographic crates**: `ring` 0.17.14 (`Apache-2.0 AND
  ISC`; BoringSSL Apache-2.0 portions and ISC portions copyright 2015–2025
  Brian Smith), `rustls-webpki` 0.103.17 (`ISC`, copyright 2015 Brian Smith),
  and `untrusted` 0.9.0 (`ISC`, copyright 2015–2016 Brian Smith). The ISC
  terms reproduced earlier in this file apply.
- **Zlib-licensed crates**: `foldhash` 0.1.5 (copyright (c) 2024 Orson
  Peters) and `zlib-rs` 0.6.9 (copyright (c) 2024 Trifecta Tech Foundation).
- **SQLite**: `libsqlite3-sys` 0.35.0 (`MIT`, The rusqlite developers)
  bundles SQLite, which has been dedicated to the Public Domain by its
  authors.
- **Unicode-3.0 crates**: The Unicode-3.0 terms and notices for the ICU4X
  crates and `unicode-ident` are reproduced below.

| Crate | Version | License |
| --- | --- | --- |
| [`adler2`](https://crates.io/crates/adler2/2.0.1) | 2.0.1 | 0BSD OR MIT OR Apache-2.0 |
| [`aead`](https://crates.io/crates/aead/0.5.2) | 0.5.2 | MIT OR Apache-2.0 |
| [`aes`](https://crates.io/crates/aes/0.8.4) | 0.8.4 | MIT OR Apache-2.0 |
| [`aes-gcm`](https://crates.io/crates/aes-gcm/0.10.3) | 0.10.3 | Apache-2.0 OR MIT |
| [`aho-corasick`](https://crates.io/crates/aho-corasick/1.1.5) | 1.1.5 | Unlicense OR MIT |
| [`alacritty_terminal`](https://crates.io/crates/alacritty_terminal/0.26.0) | 0.26.0 | Apache-2.0 |
| [`anstream`](https://crates.io/crates/anstream/1.0.1) | 1.0.1 | MIT OR Apache-2.0 |
| [`anstyle`](https://crates.io/crates/anstyle/1.0.15) | 1.0.15 | MIT OR Apache-2.0 |
| [`anstyle-parse`](https://crates.io/crates/anstyle-parse/1.0.1) | 1.0.1 | MIT OR Apache-2.0 |
| [`anstyle-query`](https://crates.io/crates/anstyle-query/1.1.6) | 1.1.6 | MIT OR Apache-2.0 |
| [`anstyle-wincon`](https://crates.io/crates/anstyle-wincon/3.0.12) | 3.0.12 | MIT OR Apache-2.0 |
| [`arrayvec`](https://crates.io/crates/arrayvec/0.7.9) | 0.7.9 | MIT OR Apache-2.0 |
| [`async-compression`](https://crates.io/crates/async-compression/0.4.54) | 0.4.54 | MIT OR Apache-2.0 |
| [`async-trait`](https://crates.io/crates/async-trait/0.1.92) | 0.1.92 | MIT OR Apache-2.0 |
| [`atomic-waker`](https://crates.io/crates/atomic-waker/1.1.2) | 1.1.2 | Apache-2.0 OR MIT |
| [`axum`](https://crates.io/crates/axum/0.8.9) | 0.8.9 | MIT |
| [`axum-core`](https://crates.io/crates/axum-core/0.5.6) | 0.5.6 | MIT |
| [`base64`](https://crates.io/crates/base64/0.22.1) | 0.22.1 | MIT OR Apache-2.0 |
| [`base64`](https://crates.io/crates/base64/0.23.1) | 0.23.1 | MIT OR Apache-2.0 |
| [`bitflags`](https://crates.io/crates/bitflags/2.13.2) | 2.13.2 | MIT OR Apache-2.0 |
| [`blake2`](https://crates.io/crates/blake2/0.10.6) | 0.10.6 | MIT OR Apache-2.0 |
| [`block-buffer`](https://crates.io/crates/block-buffer/0.10.4) | 0.10.4 | MIT OR Apache-2.0 |
| [`bumpalo`](https://crates.io/crates/bumpalo/3.20.4) | 3.20.4 | MIT OR Apache-2.0 |
| [`bytes`](https://crates.io/crates/bytes/1.12.2) | 1.12.2 | MIT |
| [`cc`](https://crates.io/crates/cc/1.14.0) | 1.14.0 | MIT OR Apache-2.0 |
| [`cfg-if`](https://crates.io/crates/cfg-if/1.0.5) | 1.0.5 | MIT OR Apache-2.0 |
| [`cfg_aliases`](https://crates.io/crates/cfg_aliases/0.2.2) | 0.2.2 | MIT |
| [`chacha20`](https://crates.io/crates/chacha20/0.9.1) | 0.9.1 | Apache-2.0 OR MIT |
| [`chacha20`](https://crates.io/crates/chacha20/0.10.2) | 0.10.2 | MIT OR Apache-2.0 |
| [`chacha20poly1305`](https://crates.io/crates/chacha20poly1305/0.10.1) | 0.10.1 | Apache-2.0 OR MIT |
| [`cipher`](https://crates.io/crates/cipher/0.4.4) | 0.4.4 | MIT OR Apache-2.0 |
| [`clap`](https://crates.io/crates/clap/4.6.10) | 4.6.10 | MIT OR Apache-2.0 |
| [`clap_builder`](https://crates.io/crates/clap_builder/4.6.10) | 4.6.10 | MIT OR Apache-2.0 |
| [`clap_derive`](https://crates.io/crates/clap_derive/4.6.9) | 4.6.9 | MIT OR Apache-2.0 |
| [`clap_lex`](https://crates.io/crates/clap_lex/1.1.2) | 1.1.2 | MIT OR Apache-2.0 |
| [`colorchoice`](https://crates.io/crates/colorchoice/1.0.6) | 1.0.6 | MIT OR Apache-2.0 |
| [`compression-codecs`](https://crates.io/crates/compression-codecs/0.4.49) | 0.4.49 | MIT OR Apache-2.0 |
| [`compression-core`](https://crates.io/crates/compression-core/0.4.34) | 0.4.34 | MIT OR Apache-2.0 |
| [`concurrent-queue`](https://crates.io/crates/concurrent-queue/2.5.0) | 2.5.0 | Apache-2.0 OR MIT |
| [`core-foundation`](https://crates.io/crates/core-foundation/0.10.1) | 0.10.1 | MIT OR Apache-2.0 |
| [`core-foundation-sys`](https://crates.io/crates/core-foundation-sys/0.8.7) | 0.8.7 | MIT OR Apache-2.0 |
| [`cpufeatures`](https://crates.io/crates/cpufeatures/0.2.17) | 0.2.17 | MIT OR Apache-2.0 |
| [`cpufeatures`](https://crates.io/crates/cpufeatures/0.3.2) | 0.3.2 | MIT OR Apache-2.0 |
| [`crc32fast`](https://crates.io/crates/crc32fast/1.5.6) | 1.5.6 | MIT OR Apache-2.0 |
| [`crossbeam-utils`](https://crates.io/crates/crossbeam-utils/0.8.23) | 0.8.23 | MIT OR Apache-2.0 |
| [`crypto-common`](https://crates.io/crates/crypto-common/0.1.7) | 0.1.7 | MIT OR Apache-2.0 |
| [`ctr`](https://crates.io/crates/ctr/0.9.2) | 0.9.2 | MIT OR Apache-2.0 |
| [`cursor-icon`](https://crates.io/crates/cursor-icon/1.2.0) | 1.2.0 | MIT OR Apache-2.0 OR Zlib |
| [`curve25519-dalek`](https://crates.io/crates/curve25519-dalek/4.1.3) | 4.1.3 | BSD-3-Clause |
| [`curve25519-dalek-derive`](https://crates.io/crates/curve25519-dalek-derive/0.1.1) | 0.1.1 | MIT/Apache-2.0 |
| [`data-encoding`](https://crates.io/crates/data-encoding/2.11.1) | 2.11.1 | MIT |
| [`deranged`](https://crates.io/crates/deranged/0.5.9) | 0.5.9 | MIT OR Apache-2.0 |
| [`digest`](https://crates.io/crates/digest/0.10.7) | 0.10.7 | MIT OR Apache-2.0 |
| [`dirs`](https://crates.io/crates/dirs/6.0.0) | 6.0.0 | MIT OR Apache-2.0 |
| [`dirs-sys`](https://crates.io/crates/dirs-sys/0.5.0) | 0.5.0 | MIT OR Apache-2.0 |
| [`displaydoc`](https://crates.io/crates/displaydoc/0.2.7) | 0.2.7 | MIT OR Apache-2.0 |
| [`dyn-clone`](https://crates.io/crates/dyn-clone/1.0.20) | 1.0.20 | MIT OR Apache-2.0 |
| [`equivalent`](https://crates.io/crates/equivalent/1.0.3) | 1.0.3 | Apache-2.0 OR MIT |
| [`errno`](https://crates.io/crates/errno/0.3.15) | 0.3.15 | MIT OR Apache-2.0 |
| [`fallible-iterator`](https://crates.io/crates/fallible-iterator/0.3.0) | 0.3.0 | MIT/Apache-2.0 |
| [`fallible-streaming-iterator`](https://crates.io/crates/fallible-streaming-iterator/0.1.9) | 0.1.9 | MIT/Apache-2.0 |
| [`fastrand`](https://crates.io/crates/fastrand/2.5.0) | 2.5.0 | Apache-2.0 OR MIT |
| [`fiat-crypto`](https://crates.io/crates/fiat-crypto/0.2.9) | 0.2.9 | MIT OR Apache-2.0 OR BSD-1-Clause |
| [`find-msvc-tools`](https://crates.io/crates/find-msvc-tools/0.1.18) | 0.1.18 | MIT OR Apache-2.0 |
| [`flate2`](https://crates.io/crates/flate2/1.1.11) | 1.1.11 | MIT OR Apache-2.0 |
| [`fnv`](https://crates.io/crates/fnv/1.0.7) | 1.0.7 | Apache-2.0 / MIT |
| [`foldhash`](https://crates.io/crates/foldhash/0.1.5) | 0.1.5 | Zlib |
| [`form_urlencoded`](https://crates.io/crates/form_urlencoded/1.2.3) | 1.2.3 | MIT OR Apache-2.0 |
| [`futures-channel`](https://crates.io/crates/futures-channel/0.3.34) | 0.3.34 | MIT OR Apache-2.0 |
| [`futures-core`](https://crates.io/crates/futures-core/0.3.34) | 0.3.34 | MIT OR Apache-2.0 |
| [`futures-io`](https://crates.io/crates/futures-io/0.3.34) | 0.3.34 | MIT OR Apache-2.0 |
| [`futures-macro`](https://crates.io/crates/futures-macro/0.3.34) | 0.3.34 | MIT OR Apache-2.0 |
| [`futures-sink`](https://crates.io/crates/futures-sink/0.3.34) | 0.3.34 | MIT OR Apache-2.0 |
| [`futures-task`](https://crates.io/crates/futures-task/0.3.34) | 0.3.34 | MIT OR Apache-2.0 |
| [`futures-util`](https://crates.io/crates/futures-util/0.3.34) | 0.3.34 | MIT OR Apache-2.0 |
| [`generic-array`](https://crates.io/crates/generic-array/0.14.7) | 0.14.7 | MIT |
| [`getrandom`](https://crates.io/crates/getrandom/0.2.17) | 0.2.17 | MIT OR Apache-2.0 |
| [`getrandom`](https://crates.io/crates/getrandom/0.3.4) | 0.3.4 | MIT OR Apache-2.0 |
| [`getrandom`](https://crates.io/crates/getrandom/0.4.3) | 0.4.3 | MIT OR Apache-2.0 |
| [`ghash`](https://crates.io/crates/ghash/0.5.1) | 0.5.1 | Apache-2.0 OR MIT |
| [`h2`](https://crates.io/crates/h2/0.4.21) | 0.4.21 | MIT |
| [`hashbrown`](https://crates.io/crates/hashbrown/0.15.5) | 0.15.5 | MIT OR Apache-2.0 |
| [`hashbrown`](https://crates.io/crates/hashbrown/0.17.2) | 0.17.2 | MIT OR Apache-2.0 |
| [`hashlink`](https://crates.io/crates/hashlink/0.10.0) | 0.10.0 | MIT OR Apache-2.0 |
| [`heck`](https://crates.io/crates/heck/0.5.0) | 0.5.0 | MIT OR Apache-2.0 |
| [`hermit-abi`](https://crates.io/crates/hermit-abi/0.5.3) | 0.5.3 | MIT OR Apache-2.0 |
| [`hex`](https://crates.io/crates/hex/0.4.3) | 0.4.3 | MIT OR Apache-2.0 |
| [`hmac`](https://crates.io/crates/hmac/0.12.1) | 0.12.1 | MIT OR Apache-2.0 |
| [`home`](https://crates.io/crates/home/0.5.12) | 0.5.12 | MIT OR Apache-2.0 |
| [`http`](https://crates.io/crates/http/1.6.0) | 1.6.0 | MIT OR Apache-2.0 |
| [`http-body`](https://crates.io/crates/http-body/1.1.0) | 1.1.0 | MIT |
| [`http-body-util`](https://crates.io/crates/http-body-util/0.1.5) | 0.1.5 | MIT |
| [`httparse`](https://crates.io/crates/httparse/1.10.1) | 1.10.1 | MIT OR Apache-2.0 |
| [`httpdate`](https://crates.io/crates/httpdate/1.0.4) | 1.0.4 | MIT OR Apache-2.0 |
| [`hyper`](https://crates.io/crates/hyper/1.13.1) | 1.13.1 | MIT |
| [`hyper-rustls`](https://crates.io/crates/hyper-rustls/0.27.10) | 0.27.10 | Apache-2.0 OR ISC OR MIT |
| [`hyper-util`](https://crates.io/crates/hyper-util/0.1.22) | 0.1.22 | MIT |
| [`icu_collections`](https://crates.io/crates/icu_collections/2.4.0) | 2.4.0 | Unicode-3.0 |
| [`icu_locale_core`](https://crates.io/crates/icu_locale_core/2.4.0) | 2.4.0 | Unicode-3.0 |
| [`icu_normalizer`](https://crates.io/crates/icu_normalizer/2.4.0) | 2.4.0 | Unicode-3.0 |
| [`icu_normalizer_data`](https://crates.io/crates/icu_normalizer_data/2.4.0) | 2.4.0 | Unicode-3.0 |
| [`icu_properties`](https://crates.io/crates/icu_properties/2.4.0) | 2.4.0 | Unicode-3.0 |
| [`icu_properties_data`](https://crates.io/crates/icu_properties_data/2.4.0) | 2.4.0 | Unicode-3.0 |
| [`icu_provider`](https://crates.io/crates/icu_provider/2.4.0) | 2.4.0 | Unicode-3.0 |
| [`idna`](https://crates.io/crates/idna/1.1.0) | 1.1.0 | MIT OR Apache-2.0 |
| [`idna_adapter`](https://crates.io/crates/idna_adapter/1.2.2) | 1.2.2 | Apache-2.0 OR MIT |
| [`indexmap`](https://crates.io/crates/indexmap/2.15.0) | 2.15.0 | Apache-2.0 OR MIT |
| [`inout`](https://crates.io/crates/inout/0.1.4) | 0.1.4 | MIT OR Apache-2.0 |
| [`ipnet`](https://crates.io/crates/ipnet/2.12.3) | 2.12.3 | MIT OR Apache-2.0 |
| [`is_terminal_polyfill`](https://crates.io/crates/is_terminal_polyfill/1.70.2) | 1.70.2 | MIT OR Apache-2.0 |
| [`itoa`](https://crates.io/crates/itoa/1.0.19) | 1.0.19 | MIT OR Apache-2.0 |
| [`js-sys`](https://crates.io/crates/js-sys/0.3.107) | 0.3.107 | MIT OR Apache-2.0 |
| [`lazy_static`](https://crates.io/crates/lazy_static/1.5.1) | 1.5.1 | MIT OR Apache-2.0 |
| [`libc`](https://crates.io/crates/libc/0.2.191) | 0.2.191 | MIT OR Apache-2.0 |
| [`libredox`](https://crates.io/crates/libredox/0.1.25) | 0.1.25 | MIT |
| [`libsqlite3-sys`](https://crates.io/crates/libsqlite3-sys/0.35.0) | 0.35.0 | MIT |
| [`linux-raw-sys`](https://crates.io/crates/linux-raw-sys/0.12.1) | 0.12.1 | Apache-2.0 WITH LLVM-exception OR Apache-2.0 OR MIT |
| [`litemap`](https://crates.io/crates/litemap/0.8.3) | 0.8.3 | Unicode-3.0 |
| [`lock_api`](https://crates.io/crates/lock_api/0.4.14) | 0.4.14 | MIT OR Apache-2.0 |
| [`log`](https://crates.io/crates/log/0.4.35) | 0.4.35 | MIT OR Apache-2.0 |
| [`lru-slab`](https://crates.io/crates/lru-slab/0.1.3) | 0.1.3 | MIT OR Apache-2.0 OR Zlib |
| [`matchers`](https://crates.io/crates/matchers/0.2.0) | 0.2.0 | MIT |
| [`matchit`](https://crates.io/crates/matchit/0.8.4) | 0.8.4 | MIT AND BSD-3-Clause |
| [`memchr`](https://crates.io/crates/memchr/2.8.3) | 2.8.3 | Unlicense OR MIT |
| [`mime`](https://crates.io/crates/mime/0.3.18) | 0.3.18 | MIT OR Apache-2.0 |
| [`miniz_oxide`](https://crates.io/crates/miniz_oxide/0.9.1) | 0.9.1 | MIT OR Zlib OR Apache-2.0 |
| [`mio`](https://crates.io/crates/mio/1.2.6) | 1.2.6 | MIT |
| [`miow`](https://crates.io/crates/miow/0.6.1) | 0.6.1 | MIT OR Apache-2.0 |
| [`nu-ansi-term`](https://crates.io/crates/nu-ansi-term/0.50.3) | 0.50.3 | MIT |
| [`num-conv`](https://crates.io/crates/num-conv/0.2.2) | 0.2.2 | MIT OR Apache-2.0 |
| [`once_cell`](https://crates.io/crates/once_cell/1.21.4) | 1.21.4 | MIT OR Apache-2.0 |
| [`once_cell_polyfill`](https://crates.io/crates/once_cell_polyfill/1.70.2) | 1.70.2 | MIT OR Apache-2.0 |
| [`opaque-debug`](https://crates.io/crates/opaque-debug/0.3.1) | 0.3.1 | MIT OR Apache-2.0 |
| [`openssl-probe`](https://crates.io/crates/openssl-probe/0.2.2) | 0.2.2 | MIT OR Apache-2.0 |
| [`option-ext`](https://crates.io/crates/option-ext/0.2.0) | 0.2.0 | MPL-2.0 |
| [`parking_lot`](https://crates.io/crates/parking_lot/0.12.5) | 0.12.5 | MIT OR Apache-2.0 |
| [`parking_lot_core`](https://crates.io/crates/parking_lot_core/0.9.12) | 0.9.12 | MIT OR Apache-2.0 |
| [`percent-encoding`](https://crates.io/crates/percent-encoding/2.3.2) | 2.3.2 | MIT OR Apache-2.0 |
| [`pin-project-lite`](https://crates.io/crates/pin-project-lite/0.2.19) | 0.2.19 | Apache-2.0 OR MIT |
| [`piper`](https://crates.io/crates/piper/0.2.5) | 0.2.5 | MIT OR Apache-2.0 |
| [`pkg-config`](https://crates.io/crates/pkg-config/0.3.34) | 0.3.34 | MIT OR Apache-2.0 |
| [`polling`](https://crates.io/crates/polling/3.12.0) | 3.12.0 | Apache-2.0 OR MIT |
| [`poly1305`](https://crates.io/crates/poly1305/0.8.0) | 0.8.0 | Apache-2.0 OR MIT |
| [`polyval`](https://crates.io/crates/polyval/0.6.2) | 0.6.2 | Apache-2.0 OR MIT |
| [`potential_utf`](https://crates.io/crates/potential_utf/0.1.6) | 0.1.6 | Unicode-3.0 |
| [`powerfmt`](https://crates.io/crates/powerfmt/0.2.1) | 0.2.1 | MIT OR Apache-2.0 |
| [`ppv-lite86`](https://crates.io/crates/ppv-lite86/0.2.21) | 0.2.21 | MIT OR Apache-2.0 |
| [`proc-macro2`](https://crates.io/crates/proc-macro2/1.0.107) | 1.0.107 | MIT OR Apache-2.0 |
| [`quinn`](https://crates.io/crates/quinn/0.11.12) | 0.11.12 | MIT OR Apache-2.0 |
| [`quinn-proto`](https://crates.io/crates/quinn-proto/0.11.19) | 0.11.19 | MIT OR Apache-2.0 |
| [`quinn-udp`](https://crates.io/crates/quinn-udp/0.5.16) | 0.5.16 | MIT OR Apache-2.0 |
| [`quote`](https://crates.io/crates/quote/1.0.47) | 1.0.47 | MIT OR Apache-2.0 |
| [`r-efi`](https://crates.io/crates/r-efi/5.3.0) | 5.3.0 | MIT OR Apache-2.0 OR LGPL-2.1-or-later |
| [`r-efi`](https://crates.io/crates/r-efi/6.0.0) | 6.0.0 | MIT OR Apache-2.0 OR LGPL-2.1-or-later |
| [`rand`](https://crates.io/crates/rand/0.9.5) | 0.9.5 | MIT OR Apache-2.0 |
| [`rand`](https://crates.io/crates/rand/0.10.5) | 0.10.5 | MIT OR Apache-2.0 |
| [`rand_chacha`](https://crates.io/crates/rand_chacha/0.9.0) | 0.9.0 | MIT OR Apache-2.0 |
| [`rand_core`](https://crates.io/crates/rand_core/0.6.4) | 0.6.4 | MIT OR Apache-2.0 |
| [`rand_core`](https://crates.io/crates/rand_core/0.9.5) | 0.9.5 | MIT OR Apache-2.0 |
| [`rand_core`](https://crates.io/crates/rand_core/0.10.1) | 0.10.1 | MIT OR Apache-2.0 |
| [`rand_pcg`](https://crates.io/crates/rand_pcg/0.10.3) | 0.10.3 | MIT OR Apache-2.0 |
| [`redox_syscall`](https://crates.io/crates/redox_syscall/0.5.18) | 0.5.18 | MIT |
| [`redox_users`](https://crates.io/crates/redox_users/0.5.3) | 0.5.3 | MIT |
| [`ref-cast`](https://crates.io/crates/ref-cast/1.0.27) | 1.0.27 | MIT OR Apache-2.0 |
| [`ref-cast-impl`](https://crates.io/crates/ref-cast-impl/1.0.27) | 1.0.27 | MIT OR Apache-2.0 |
| [`regex`](https://crates.io/crates/regex/1.13.2) | 1.13.2 | MIT OR Apache-2.0 |
| [`regex-automata`](https://crates.io/crates/regex-automata/0.4.19) | 0.4.19 | MIT OR Apache-2.0 |
| [`regex-syntax`](https://crates.io/crates/regex-syntax/0.8.12) | 0.8.12 | MIT OR Apache-2.0 |
| [`reqwest`](https://crates.io/crates/reqwest/0.12.28) | 0.12.28 | MIT OR Apache-2.0 |
| [`ring`](https://crates.io/crates/ring/0.17.14) | 0.17.14 | Apache-2.0 AND ISC |
| [`rusqlite`](https://crates.io/crates/rusqlite/0.37.0) | 0.37.0 | MIT |
| [`rustc-hash`](https://crates.io/crates/rustc-hash/2.1.4) | 2.1.4 | Apache-2.0 OR MIT |
| [`rustc_version`](https://crates.io/crates/rustc_version/0.4.1) | 0.4.1 | MIT OR Apache-2.0 |
| [`rustix`](https://crates.io/crates/rustix/1.1.6) | 1.1.6 | Apache-2.0 WITH LLVM-exception OR Apache-2.0 OR MIT |
| [`rustix-openpty`](https://crates.io/crates/rustix-openpty/0.2.0) | 0.2.0 | Apache-2.0 WITH LLVM-exception OR Apache-2.0 OR MIT |
| [`rustls`](https://crates.io/crates/rustls/0.23.49) | 0.23.49 | Apache-2.0 OR ISC OR MIT |
| [`rustls-native-certs`](https://crates.io/crates/rustls-native-certs/0.8.5) | 0.8.5 | Apache-2.0 OR ISC OR MIT |
| [`rustls-pki-types`](https://crates.io/crates/rustls-pki-types/1.16.0) | 1.16.0 | MIT OR Apache-2.0 |
| [`rustls-webpki`](https://crates.io/crates/rustls-webpki/0.103.17) | 0.103.17 | ISC |
| [`rustversion`](https://crates.io/crates/rustversion/1.0.23) | 1.0.23 | MIT OR Apache-2.0 |
| [`ryu`](https://crates.io/crates/ryu/1.0.23) | 1.0.23 | Apache-2.0 OR BSL-1.0 |
| [`same-file`](https://crates.io/crates/same-file/1.0.6) | 1.0.6 | Unlicense/MIT |
| [`schannel`](https://crates.io/crates/schannel/0.1.31) | 0.1.31 | MIT |
| [`schemars`](https://crates.io/crates/schemars/1.2.3) | 1.2.3 | MIT |
| [`schemars_derive`](https://crates.io/crates/schemars_derive/1.2.3) | 1.2.3 | MIT |
| [`scopeguard`](https://crates.io/crates/scopeguard/1.2.0) | 1.2.0 | MIT OR Apache-2.0 |
| [`security-framework`](https://crates.io/crates/security-framework/3.7.0) | 3.7.0 | MIT OR Apache-2.0 |
| [`security-framework-sys`](https://crates.io/crates/security-framework-sys/2.17.0) | 2.17.0 | MIT OR Apache-2.0 |
| [`semver`](https://crates.io/crates/semver/1.0.28) | 1.0.28 | MIT OR Apache-2.0 |
| [`serde`](https://crates.io/crates/serde/1.0.229) | 1.0.229 | MIT OR Apache-2.0 |
| [`serde_core`](https://crates.io/crates/serde_core/1.0.229) | 1.0.229 | MIT OR Apache-2.0 |
| [`serde_derive`](https://crates.io/crates/serde_derive/1.0.229) | 1.0.229 | MIT OR Apache-2.0 |
| [`serde_derive_internals`](https://crates.io/crates/serde_derive_internals/0.30.0) | 0.30.0 | MIT OR Apache-2.0 |
| [`serde_json`](https://crates.io/crates/serde_json/1.0.154) | 1.0.154 | MIT OR Apache-2.0 |
| [`serde_path_to_error`](https://crates.io/crates/serde_path_to_error/0.1.20) | 0.1.20 | MIT OR Apache-2.0 |
| [`serde_urlencoded`](https://crates.io/crates/serde_urlencoded/0.7.1) | 0.7.1 | MIT/Apache-2.0 |
| [`sha1`](https://crates.io/crates/sha1/0.10.7) | 0.10.7 | MIT OR Apache-2.0 |
| [`sha2`](https://crates.io/crates/sha2/0.10.9) | 0.10.9 | MIT OR Apache-2.0 |
| [`sharded-slab`](https://crates.io/crates/sharded-slab/0.1.7) | 0.1.7 | MIT |
| [`shlex`](https://crates.io/crates/shlex/2.0.1) | 2.0.1 | MIT OR Apache-2.0 |
| [`signal-hook`](https://crates.io/crates/signal-hook/0.4.6) | 0.4.6 | MIT OR Apache-2.0 |
| [`signal-hook-registry`](https://crates.io/crates/signal-hook-registry/1.4.8) | 1.4.8 | MIT OR Apache-2.0 |
| [`simd-adler32`](https://crates.io/crates/simd-adler32/0.3.10) | 0.3.10 | MIT |
| [`slab`](https://crates.io/crates/slab/0.4.12) | 0.4.12 | MIT |
| [`smallvec`](https://crates.io/crates/smallvec/1.16.6) | 1.16.6 | MIT OR Apache-2.0 |
| [`snow`](https://crates.io/crates/snow/0.10.3) | 0.10.3 | Apache-2.0 OR MIT |
| [`socket2`](https://crates.io/crates/socket2/0.6.7) | 0.6.7 | MIT OR Apache-2.0 |
| [`stable_deref_trait`](https://crates.io/crates/stable_deref_trait/1.2.1) | 1.2.1 | MIT OR Apache-2.0 |
| [`strsim`](https://crates.io/crates/strsim/0.11.1) | 0.11.1 | MIT |
| [`subtle`](https://crates.io/crates/subtle/2.6.1) | 2.6.1 | BSD-3-Clause |
| [`syn`](https://crates.io/crates/syn/2.0.119) | 2.0.119 | MIT OR Apache-2.0 |
| [`syn`](https://crates.io/crates/syn/3.0.10) | 3.0.10 | MIT OR Apache-2.0 |
| [`sync_wrapper`](https://crates.io/crates/sync_wrapper/1.0.3) | 1.0.3 | Apache-2.0 |
| [`synstructure`](https://crates.io/crates/synstructure/0.14.0) | 0.14.0 | MIT |
| [`tempfile`](https://crates.io/crates/tempfile/3.27.0) | 3.27.0 | MIT OR Apache-2.0 |
| [`termcolor`](https://crates.io/crates/termcolor/1.4.1) | 1.4.1 | Unlicense OR MIT |
| [`thiserror`](https://crates.io/crates/thiserror/2.0.21) | 2.0.21 | MIT OR Apache-2.0 |
| [`thiserror-impl`](https://crates.io/crates/thiserror-impl/2.0.21) | 2.0.21 | MIT OR Apache-2.0 |
| [`thread_local`](https://crates.io/crates/thread_local/1.1.10) | 1.1.10 | MIT OR Apache-2.0 |
| [`time`](https://crates.io/crates/time/0.3.55) | 0.3.55 | MIT OR Apache-2.0 |
| [`time-core`](https://crates.io/crates/time-core/0.1.9) | 0.1.9 | MIT OR Apache-2.0 |
| [`time-macros`](https://crates.io/crates/time-macros/0.2.32) | 0.2.32 | MIT OR Apache-2.0 |
| [`tinystr`](https://crates.io/crates/tinystr/0.8.5) | 0.8.5 | Unicode-3.0 |
| [`tinyvec`](https://crates.io/crates/tinyvec/1.13.3) | 1.13.3 | Zlib OR Apache-2.0 OR MIT |
| [`tokio`](https://crates.io/crates/tokio/1.54.2) | 1.54.2 | MIT |
| [`tokio-macros`](https://crates.io/crates/tokio-macros/2.7.2) | 2.7.2 | MIT |
| [`tokio-rustls`](https://crates.io/crates/tokio-rustls/0.26.6) | 0.26.6 | MIT OR Apache-2.0 |
| [`tokio-tungstenite`](https://crates.io/crates/tokio-tungstenite/0.28.0) | 0.28.0 | MIT |
| [`tokio-tungstenite`](https://crates.io/crates/tokio-tungstenite/0.29.0) | 0.29.0 | MIT |
| [`tokio-util`](https://crates.io/crates/tokio-util/0.7.20) | 0.7.20 | MIT |
| [`tower`](https://crates.io/crates/tower/0.5.3) | 0.5.3 | MIT |
| [`tower-http`](https://crates.io/crates/tower-http/0.6.11) | 0.6.11 | MIT |
| [`tower-layer`](https://crates.io/crates/tower-layer/0.3.3) | 0.3.3 | MIT |
| [`tower-service`](https://crates.io/crates/tower-service/0.3.3) | 0.3.3 | MIT |
| [`tracing`](https://crates.io/crates/tracing/0.1.45) | 0.1.45 | MIT |
| [`tracing-attributes`](https://crates.io/crates/tracing-attributes/0.1.32) | 0.1.32 | MIT |
| [`tracing-core`](https://crates.io/crates/tracing-core/0.1.37) | 0.1.37 | MIT |
| [`tracing-log`](https://crates.io/crates/tracing-log/0.2.0) | 0.2.0 | MIT |
| [`tracing-subscriber`](https://crates.io/crates/tracing-subscriber/0.3.24) | 0.3.24 | MIT |
| [`try-lock`](https://crates.io/crates/try-lock/0.2.5) | 0.2.5 | MIT |
| [`ts-rs`](https://crates.io/crates/ts-rs/11.1.0) | 11.1.0 | MIT |
| [`ts-rs-macros`](https://crates.io/crates/ts-rs-macros/11.1.0) | 11.1.0 | MIT |
| [`tungstenite`](https://crates.io/crates/tungstenite/0.28.0) | 0.28.0 | MIT OR Apache-2.0 |
| [`tungstenite`](https://crates.io/crates/tungstenite/0.29.0) | 0.29.0 | MIT OR Apache-2.0 |
| [`typenum`](https://crates.io/crates/typenum/1.20.1) | 1.20.1 | MIT OR Apache-2.0 |
| [`unicode-ident`](https://crates.io/crates/unicode-ident/1.0.27) | 1.0.27 | (MIT OR Apache-2.0) AND Unicode-3.0 |
| [`unicode-width`](https://crates.io/crates/unicode-width/0.2.3) | 0.2.3 | MIT OR Apache-2.0 |
| [`universal-hash`](https://crates.io/crates/universal-hash/0.5.1) | 0.5.1 | MIT OR Apache-2.0 |
| [`untrusted`](https://crates.io/crates/untrusted/0.9.0) | 0.9.0 | ISC |
| [`url`](https://crates.io/crates/url/2.5.9) | 2.5.9 | MIT OR Apache-2.0 |
| [`utf-8`](https://crates.io/crates/utf-8/0.7.6) | 0.7.6 | MIT OR Apache-2.0 |
| [`utf8_iter`](https://crates.io/crates/utf8_iter/1.1.0) | 1.1.0 | Apache-2.0 OR MIT |
| [`utf8parse`](https://crates.io/crates/utf8parse/0.2.2) | 0.2.2 | Apache-2.0 OR MIT |
| [`utf_types`](https://crates.io/crates/utf_types/1.0.0) | 1.0.0 | Apache-2.0 OR MIT |
| [`uuid`](https://crates.io/crates/uuid/1.29.3) | 1.29.3 | Apache-2.0 OR MIT |
| [`valuable`](https://crates.io/crates/valuable/0.1.1) | 0.1.1 | MIT |
| [`vcpkg`](https://crates.io/crates/vcpkg/0.2.15) | 0.2.15 | MIT/Apache-2.0 |
| [`version_check`](https://crates.io/crates/version_check/0.9.5) | 0.9.5 | MIT/Apache-2.0 |
| [`vte`](https://crates.io/crates/vte/0.15.0) | 0.15.0 | Apache-2.0 OR MIT |
| [`walkdir`](https://crates.io/crates/walkdir/2.5.1) | 2.5.1 | Unlicense/MIT |
| [`want`](https://crates.io/crates/want/0.3.2) | 0.3.2 | MIT |
| [`wasi`](https://crates.io/crates/wasi/0.11.1+wasi-snapshot-preview1) | 0.11.1+wasi-snapshot-preview1 | Apache-2.0 WITH LLVM-exception OR Apache-2.0 OR MIT |
| [`wasip2`](https://crates.io/crates/wasip2/1.0.4+wasi-0.2.12) | 1.0.4+wasi-0.2.12 | Apache-2.0 WITH LLVM-exception OR Apache-2.0 OR MIT |
| [`wasm-bindgen`](https://crates.io/crates/wasm-bindgen/0.2.130) | 0.2.130 | MIT OR Apache-2.0 |
| [`wasm-bindgen-futures`](https://crates.io/crates/wasm-bindgen-futures/0.4.80) | 0.4.80 | MIT OR Apache-2.0 |
| [`wasm-bindgen-macro`](https://crates.io/crates/wasm-bindgen-macro/0.2.130) | 0.2.130 | MIT OR Apache-2.0 |
| [`wasm-bindgen-macro-support`](https://crates.io/crates/wasm-bindgen-macro-support/0.2.130) | 0.2.130 | MIT OR Apache-2.0 |
| [`wasm-bindgen-shared`](https://crates.io/crates/wasm-bindgen-shared/0.2.130) | 0.2.130 | MIT OR Apache-2.0 |
| [`wasm-streams`](https://crates.io/crates/wasm-streams/0.4.2) | 0.4.2 | MIT OR Apache-2.0 |
| [`web-sys`](https://crates.io/crates/web-sys/0.3.107) | 0.3.107 | MIT OR Apache-2.0 |
| [`web-time`](https://crates.io/crates/web-time/1.1.0) | 1.1.0 | MIT OR Apache-2.0 |
| [`winapi-util`](https://crates.io/crates/winapi-util/0.1.11) | 0.1.11 | Unlicense OR MIT |
| [`windows-link`](https://crates.io/crates/windows-link/0.2.1) | 0.2.1 | MIT OR Apache-2.0 |
| [`windows-link`](https://crates.io/crates/windows-link/0.101.0) | 0.101.0 | MIT OR Apache-2.0 |
| [`windows-sys`](https://crates.io/crates/windows-sys/0.52.0) | 0.52.0 | MIT OR Apache-2.0 |
| [`windows-sys`](https://crates.io/crates/windows-sys/0.59.0) | 0.59.0 | MIT OR Apache-2.0 |
| [`windows-sys`](https://crates.io/crates/windows-sys/0.61.2) | 0.61.2 | MIT OR Apache-2.0 |
| [`windows-sys`](https://crates.io/crates/windows-sys/0.101.0) | 0.101.0 | MIT OR Apache-2.0 |
| [`windows-targets`](https://crates.io/crates/windows-targets/0.52.6) | 0.52.6 | MIT OR Apache-2.0 |
| [`windows_aarch64_gnullvm`](https://crates.io/crates/windows_aarch64_gnullvm/0.52.6) | 0.52.6 | MIT OR Apache-2.0 |
| [`windows_aarch64_msvc`](https://crates.io/crates/windows_aarch64_msvc/0.52.6) | 0.52.6 | MIT OR Apache-2.0 |
| [`windows_i686_gnu`](https://crates.io/crates/windows_i686_gnu/0.52.6) | 0.52.6 | MIT OR Apache-2.0 |
| [`windows_i686_gnullvm`](https://crates.io/crates/windows_i686_gnullvm/0.52.6) | 0.52.6 | MIT OR Apache-2.0 |
| [`windows_i686_msvc`](https://crates.io/crates/windows_i686_msvc/0.52.6) | 0.52.6 | MIT OR Apache-2.0 |
| [`windows_x86_64_gnu`](https://crates.io/crates/windows_x86_64_gnu/0.52.6) | 0.52.6 | MIT OR Apache-2.0 |
| [`windows_x86_64_gnullvm`](https://crates.io/crates/windows_x86_64_gnullvm/0.52.6) | 0.52.6 | MIT OR Apache-2.0 |
| [`windows_x86_64_msvc`](https://crates.io/crates/windows_x86_64_msvc/0.52.6) | 0.52.6 | MIT OR Apache-2.0 |
| [`wit-bindgen`](https://crates.io/crates/wit-bindgen/0.57.1) | 0.57.1 | Apache-2.0 WITH LLVM-exception OR Apache-2.0 OR MIT |
| [`writeable`](https://crates.io/crates/writeable/0.6.4) | 0.6.4 | Unicode-3.0 |
| [`yoke`](https://crates.io/crates/yoke/0.8.4) | 0.8.4 | Unicode-3.0 |
| [`yoke-derive`](https://crates.io/crates/yoke-derive/0.8.4) | 0.8.4 | Unicode-3.0 |
| [`zerocopy`](https://crates.io/crates/zerocopy/0.8.66) | 0.8.66 | BSD-2-Clause OR Apache-2.0 OR MIT |
| [`zerocopy-derive`](https://crates.io/crates/zerocopy-derive/0.8.66) | 0.8.66 | BSD-2-Clause OR Apache-2.0 OR MIT |
| [`zerofrom`](https://crates.io/crates/zerofrom/0.1.8) | 0.1.8 | Unicode-3.0 |
| [`zerofrom-derive`](https://crates.io/crates/zerofrom-derive/0.1.8) | 0.1.8 | Unicode-3.0 |
| [`zeroize`](https://crates.io/crates/zeroize/1.9.2) | 1.9.2 | Apache-2.0 OR MIT |
| [`zerotrie`](https://crates.io/crates/zerotrie/0.2.5) | 0.2.5 | Unicode-3.0 |
| [`zerovec`](https://crates.io/crates/zerovec/0.11.9) | 0.11.9 | Unicode-3.0 |
| [`zerovec-derive`](https://crates.io/crates/zerovec-derive/0.11.7) | 0.11.7 | Unicode-3.0 |
| [`zlib-rs`](https://crates.io/crates/zlib-rs/0.6.9) | 0.6.9 | Zlib |
| [`zmij`](https://crates.io/crates/zmij/1.0.23) | 1.0.23 | MIT |

### Unicode-3.0 notice for ICU4X

```text
UNICODE LICENSE V3

COPYRIGHT AND PERMISSION NOTICE

Copyright © 2020-2024 Unicode, Inc.

NOTICE TO USER: Carefully read the following legal agreement. BY
DOWNLOADING, INSTALLING, COPYING OR OTHERWISE USING DATA FILES, AND/OR
SOFTWARE, YOU UNEQUIVOCALLY ACCEPT, AND AGREE TO BE BOUND BY, ALL OF THE
TERMS AND CONDITIONS OF THIS AGREEMENT. IF YOU DO NOT AGREE, DO NOT
DOWNLOAD, INSTALL, COPY, DISTRIBUTE OR USE THE DATA FILES OR SOFTWARE.

Permission is hereby granted, free of charge, to any person obtaining a
copy of data files and any associated documentation (the "Data Files") or
software and any associated documentation (the "Software") to deal in the
Data Files or Software without restriction, including without limitation
the rights to use, copy, modify, merge, publish, distribute, and/or sell
copies of the Data Files or Software, and to permit persons to whom the
Data Files or Software are furnished to do so, provided that either (a)
this copyright and permission notice appear with all copies of the Data
Files or Software, or (b) this copyright and permission notice appear in
associated Documentation.

THE DATA FILES AND SOFTWARE ARE PROVIDED "AS IS", WITHOUT WARRANTY OF ANY
KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF
MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT OF
THIRD PARTY RIGHTS.

IN NO EVENT SHALL THE COPYRIGHT HOLDER OR HOLDERS INCLUDED IN THIS NOTICE
BE LIABLE FOR ANY CLAIM, OR ANY SPECIAL INDIRECT OR CONSEQUENTIAL DAMAGES,
OR ANY DAMAGES WHATSOEVER RESULTING FROM LOSS OF USE, DATA OR PROFITS,
WHETHER IN AN ACTION OF CONTRACT, NEGLIGENCE OR OTHER TORTIOUS ACTION,
ARISING OUT OF OR IN CONNECTION WITH THE USE OR PERFORMANCE OF THE DATA
FILES OR SOFTWARE.

Except as contained in this notice, the name of a copyright holder shall
not be used in advertising or otherwise to promote the sale, use or other
dealings in these Data Files or Software without prior written
authorization of the copyright holder.

SPDX-License-Identifier: Unicode-3.0

—

Portions of ICU4X may have been adapted from ICU4C and/or ICU4J.
ICU 1.8.1 to ICU 57.1 © 1995-2016 International Business Machines Corporation and others.
```

### Unicode-3.0 notice for unicode-ident

```text
UNICODE LICENSE V3

COPYRIGHT AND PERMISSION NOTICE

Copyright © 1991-2023 Unicode, Inc.

NOTICE TO USER: Carefully read the following legal agreement. BY
DOWNLOADING, INSTALLING, COPYING OR OTHERWISE USING DATA FILES, AND/OR
SOFTWARE, YOU UNEQUIVOCALLY ACCEPT, AND AGREE TO BE BOUND BY, ALL OF THE
TERMS AND CONDITIONS OF THIS AGREEMENT. IF YOU DO NOT AGREE, DO NOT
DOWNLOAD, INSTALL, COPY, DISTRIBUTE OR USE THE DATA FILES OR SOFTWARE.

Permission is hereby granted, free of charge, to any person obtaining a
copy of data files and any associated documentation (the "Data Files") or
software and any associated documentation (the "Software") to deal in the
Data Files or Software without restriction, including without limitation
the rights to use, copy, modify, merge, publish, distribute, and/or sell
copies of the Data Files or Software, and to permit persons to whom the
Data Files or Software are furnished to do so, provided that either (a)
this copyright and permission notice appear with all copies of the Data
Files or Software, or (b) this copyright and permission notice appear in
associated Documentation.

THE DATA FILES AND SOFTWARE ARE PROVIDED "AS IS", WITHOUT WARRANTY OF ANY
KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF
MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT OF
THIRD PARTY RIGHTS.

IN NO EVENT SHALL THE COPYRIGHT HOLDER OR HOLDERS INCLUDED IN THIS NOTICE
BE LIABLE FOR ANY CLAIM, OR ANY SPECIAL INDIRECT OR CONSEQUENTIAL DAMAGES,
OR ANY DAMAGES WHATSOEVER RESULTING FROM LOSS OF USE, DATA OR PROFITS,
WHETHER IN AN ACTION OF CONTRACT, NEGLIGENCE OR OTHER TORTIOUS ACTION,
ARISING OUT OF OR IN CONNECTION WITH THE USE OR PERFORMANCE OF THE DATA
FILES OR SOFTWARE.

Except as contained in this notice, the name of a copyright holder shall
not be used in advertising or otherwise to promote the sale, use or other
dealings in these Data Files or Software without prior written
authorization of the copyright holder.
```

## Self-hosted Go relay

The separately built [relay](services/moshi-relay/README.md) links the
following direct and indirect Go modules declared in
`services/moshi-relay/go.mod`. Where indicated, the MIT and BSD-3-Clause
license texts reproduced earlier in this file apply.

- `github.com/gorilla/websocket` v1.5.3 — BSD-2-Clause. The license and
  copyright notice appear below.
  [Gorilla WebSocket](https://github.com/gorilla/websocket/tree/v1.5.3).
- `gopkg.in/yaml.v3` v3.0.1 — Contains a libyaml port under MIT and other
  code under Apache-2.0. Copyright (c) 2006–2010 and (c) 2006–2011 Kirill
  Simonov for the MIT portions; Apache-2.0 notice below.
  [YAML license](https://github.com/go-yaml/yaml/blob/v3.0.1/LICENSE).
- `modernc.org/sqlite` v1.64.0 — BSD-3-Clause. Copyright (c) 2017 The Sqlite
  Authors. Embeds SQLite, whose deliverable code and documentation are
  dedicated to the Public Domain by the SQLite authors (see upstream
  `LICENSE-SQLITE`), and bundles `sqlite-vec` under the MIT License,
  copyright (c) 2024 Alex Garcia (`LICENSE-SQLITE_VEC`). See upstream
  `LICENSE-3RD-PARTY.md` for transitive C-to-Go notices.
  [modernc.org/sqlite](https://gitlab.com/cznic/sqlite/-/tree/v1.64.0).
- `modernc.org/libc` v1.80.1 — BSD-3-Clause. Copyright (c) 2017 The Libc
  Authors. Includes transpiled C runtime portions (such as musl libc under
  MIT) documented in upstream `LICENSE-3RD-PARTY.md`.
  [modernc.org/libc](https://gitlab.com/cznic/libc/-/tree/v1.80.1).
- `modernc.org/mathutil` v1.7.1 — BSD-3-Clause. Copyright (c) 2014 The
  mathutil Authors.
  [modernc.org/mathutil](https://gitlab.com/cznic/mathutil/-/tree/v1.7.1).
- `modernc.org/memory` v1.12.1 — BSD-3-Clause. Copyright (c) 2017 The Memory
  Authors. Includes Go runtime portions copyright (c) 2009 The Go Authors
  (BSD-3-Clause) and `mmap-go` copyright (c) 2011 Evan Shaw (BSD-3-Clause).
  [modernc.org/memory](https://gitlab.com/cznic/memory/-/tree/v1.12.1).
- `github.com/dustin/go-humanize` v1.1.0 — MIT License. Copyright (c)
  2005–2008 Dustin Sallings.
  [go-humanize](https://github.com/dustin/go-humanize/tree/v1.1.0).
- `github.com/google/uuid` v1.6.0 — BSD-3-Clause. Copyright (c) 2009, 2014
  Google Inc. [google/uuid](https://github.com/google/uuid/tree/v1.6.0).
- `github.com/mattn/go-isatty` v0.0.24 — MIT License. Copyright (c) Yasuhiro
  MATSUMOTO. [go-isatty](https://github.com/mattn/go-isatty/tree/v0.0.24).
- `github.com/ncruces/go-strftime` v1.1.0 — MIT License. Copyright (c) 2022
  Nuno Cruces.
  [go-strftime](https://github.com/ncruces/go-strftime/tree/v1.1.0).
- `github.com/remyoudompheng/bigfft` v0.0.0-20230129092748-24d4a6f8daec —
  BSD-3-Clause. Copyright (c) 2012 The Go Authors.
  [bigfft](https://github.com/remyoudompheng/bigfft).
- `golang.org/x/sys` v0.49.0 — BSD-3-Clause. Copyright 2009 The Go Authors.
  [golang.org/x/sys](https://cs.opensource.google/go/x/sys/+/v0.49.0:).

### Gorilla WebSocket BSD-2-Clause license

```text
Copyright (c) 2013 The Gorilla WebSocket Authors. All rights reserved.

Redistribution and use in source and binary forms, with or without
modification, are permitted provided that the following conditions are met:

  Redistributions of source code must retain the above copyright notice, this
  list of conditions and the following disclaimer.

  Redistributions in binary form must reproduce the above copyright notice,
  this list of conditions and the following disclaimer in the documentation
  and/or other materials provided with the distribution.

THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS "AS IS" AND
ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE IMPLIED
WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE ARE
DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT HOLDER OR CONTRIBUTORS BE LIABLE
FOR ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR CONSEQUENTIAL
DAMAGES (INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR
SERVICES; LOSS OF USE, DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER
CAUSED AND ON ANY THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY,
OR TORT (INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE
OF THIS SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.
```

### YAML upstream notice

```text
Copyright 2011-2016 Canonical Ltd.

Licensed under the Apache License, Version 2.0 (the "License");
you may not use this file except in compliance with the License.
You may obtain a copy of the License at

    http://www.apache.org/licenses/LICENSE-2.0

Unless required by applicable law or agreed to in writing, software
distributed under the License is distributed on an "AS IS" BASIS,
WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
See the License for the specific language governing permissions and
limitations under the License.
```

## Vendored iOS terminal

The iPhone companion vendors the [libghostty-spm](https://github.com/Lakr233/libghostty-spm)
Swift package under [`ios/Packages/Ghostty`](ios/Packages/Ghostty/). MIT License,
copyright (c) 2026 @Lakr233. Its pinned XCFramework,
`upstream.1e9e14af5df1-3`, contains [Ghostty](https://github.com/ghostty-org/ghostty)
under the MIT License, copyright (c) 2024 Mitchell Hashimoto and the Ghostty
contributors. See the vendored [license](ios/Packages/Ghostty/LICENSE) and
[upstream component credits](ios/Packages/Ghostty/README.md#license).

## Terminal and plugin code adapted from Orca

Parts of the terminal and the plugin mechanism are adapted from Orca — https://github.com/stablyai/orca.
The Git sidebar's AI actions follow Orca's source control AI actions and hosted review
(src/shared/orca/source-control: the commit message and pull request prompts, the diff budget, the
custom command template, the check mapping, job log excerpt and fix-checks prompt, and the review
comment prompt; src/main/workbench/git-actions and src/renderer/src/forms/GitSettingsPage.tsx:
running the selected Agent with each action's command template, and Settings › Git).
Files carrying such code say so at the top. This includes most of the terminal daemon
(src/daemon: endpoint ownership, headless emulator snapshots, history files, stream
backpressure) and Orca's patch to @xterm/addon-serialize 0.15.0-beta.330
(patches/@xterm__addon-serialize@0.15.0-beta.330.patch, applied by
scripts/patch-xterm-daemon.cjs), and the remote daemon installer
(src/main/remote-daemon, after Orca's managed-server install). Split terminal tabs follow Orca's
terminal pane layout and pane drag (src/renderer/src/terminal/split-layout.ts: the split tree, the
close successor, the dividers, and dropping a pane on another's edge), and dragging a session from
the sidebar onto a pane follows Orca's session drop layer and its drop preview
(src/renderer/src/terminal/session-drag.ts and TerminalSessionDropLayer.tsx). An Agent comes back on its conversation
after its daemon terminal is cold-restored as Orca resumes agents after a cold restore
(src/daemon/agent/agent-resume.ts: which Agents stay resumable and until when, the process-ending
SessionEnd, one owning Agent per terminal, Codex's hidden threads never naming the conversation,
and the resume command with the recorded launch recipe, Claude's live effort and Codex's dropped
permission flags). The plugin mechanism is adapted from Orca's plugin
system as well (src/shared/plugins, src/main/plugins, src/preload/plugin-frame-guest.ts and
src/renderer/src/plugins: the manifest schema, the wire envelope, the worker process and its
supervision, the host-call gate, and the isolated panel frames). The chat view over an Agent in a
terminal follows Orca's native chat and Chat UI settings (src/renderer/src/chat: the transcript's
rows and tool lines, the question card, the composer, and the Chat view settings page). Settings › Stats & usage follows
Orca's Stats & Usage page (src/main/usage-stats: the Claude and Codex price tables, the usage
record and deduplication rules and their host-side Python port; src/renderer/src/forms/StatsSettingsPage.tsx
and stats-model.ts: the page's layout and overview arithmetic).
The stats provider tiles, range controls and model/directory breakdowns in StatsProviderDetails.tsx
and StatsSettingsPage.tsx follow Orca's ClaudeUsagePane.tsx and CodexUsagePane.tsx (MIT, Copyright (c) 2026 Lovecast Inc.).
The structured chat follows Orca's
native chat (src/main/structured-chat: approval and question handling, interrupts, and
conversation resume, including the Codex `app-server` integration). Orca recorded the frames
replayed by tests in src/main/structured-chat/__fixtures__.
Session search follows Orca's agent session search (src/main/session-search: what is indexed and
what is left out, conversation titles, the order terms are matched in and the ranking, ported to a
host-side Python script; src/renderer/src/search and src/renderer/src/forms/SessionSearchSettingsPage.tsx:
the session list with its filters and highlighted evidence, and the per-computer settings with
clearing the searchable copy). Worktree cleanup follows Orca's workspace cleanup (src/shared/worktree-cleanup.ts,
src/main/worktree-cleanup and src/renderer/src/cleanup: the evidence a scan gathers, the at-risk
ignored-file check ported to a host-side Python script, the preflight before each removal, and the
dialog with its filters, ignore, confirm and agent-stop steps). The Agent launch catalog follows
Orca's agent launch catalog (src/shared/agent-catalog.ts and agent-launch-defaults.ts: each TUI
agent's detection names, launch command, prompt delivery, model, effort and permission flags,
install command, homepage and ACP server arguments; src/main/sessions/agent-launch.ts's
terminalAgentLaunch; src/main/agent-catalog: per-host CLI detection through the login shell's PATH
and the usual install folders; src/renderer/src/session/NewSessionAgentMenu.tsx and
src/renderer/src/forms/AgentLaunchSettingsPage.tsx: the agent picker with its install prompt and the
per-agent launch defaults; agent-launch-models.ts and AgentLaunchSettingsPage.tsx also adapt the
installed/available inventory, bundled model choices and model-specific effort filtering; src/main/agents/catalog-acp.ts and src/renderer/src/bot/bot-runs-on.ts:
Bots running on the agents with an ACP server). Agent brand icon lookup and
rendering in `src/renderer/src/shell/agent-brand-icons.tsx` adapt Orca's brand
icon component (MIT License, Copyright (c) 2026 Lovecast Inc.); third-party
product names, trademarks, and icons bundled under
`src/renderer/src/assets/agent-icons/` belong to their respective owners and
are used solely to identify compatible user-installed tools without
endorsement. A Bot's identity follows Orca's
bots (src/shared/bot-soul.ts and src/shared/bot-templates.ts: the soul and how a new Bot's is drafted,
and the built-in templates; src/main/bots/bot-template-skills: Orca's template skills, translated to
Chinese; src/main/bots/bot-journal.ts, bot-memory-tidy-up.ts, bot-skills.ts and bot-new.ts: the journal,
memory tidy-up as checked move and merge operations, each Bot's own skills, and the new-Bot flow;
src/renderer/src/bot/NewBotDialog.tsx, BotTemplatePicker.tsx and BotNameSuggestion.tsx). Bot group
rooms follow Orca's bot groups (src/renderer/src/bot/group: the approval dock, the reply mark with its
quick replies, the members dialog and the peer answer line; src/main/bots/bot-group-peer-answer.ts),
recovery follows Orca's chat recovery and usage-limit continue (src/main/structured-chat/chat-recovery.ts
and src/renderer/src/chat/ChatRecoveryBar.tsx), and an item's usage-limit wait follows Orca's
bot-item-usage-limit-wait (src/main/bots/bot-item-usage-limit-wait.ts). Bot
connectors follow Orca's connectors (src/shared/bot-connectors.ts, webhook-matcher.ts and
quoted-text-fence.ts: Who can ask, access requests and the grant confirm's facts, the webhook
filters and the fence around someone else's text; src/main/connectors: webhooks with their secrets,
recent calls and the material a call wakes a Bot with, gh account and org discovery, PR events, Bot
replies posted back, and access requests; src/renderer/src/connectors: the connectors settings page,
a Bot's connectors tab, the webhook card and secret dialog, and the access confirm). The Activity view
also reuses the adapted access-request list and grant confirm for pending requests. ELO serves
webhooks from its own local listener and polls PRs and MRs instead of Orca's cloud. Slack, Discord and
Linear for Bots follow Orca's Slack and Linear connectors and external conversations
(src/shared/chat-connectors.ts and chat-markup.ts: Slack's message markup as words;
src/main/connectors/chat-material.ts, chat-turns.ts, slack-connector.ts and linear-connector.ts: the
thread linked to a Bot chat, the reply its turn posts, Resume after a failed turn, the local-path scrub;
src/renderer/src/connectors/ChatConnectorCards.tsx: the Slack, Discord and Linear cards), reached
directly from this Mac (Slack's Socket Mode, Discord's gateway, Linear's API) instead of Orca's cloud. A Bot's chats
panel, activity and look around follow Orca's bots (src/shared/bot-chat-tree.ts and
src/main/bots/bot-chat-tree.ts: each chat with the workers it started, their order, fold counts and
paging; src/shared/bot-look-around.ts and src/main/bots/bot-look-around-*.ts: look-around presets,
hour slots and runs; src/shared/bot-views.ts and src/main/bots/bot-activity.ts: activity, up next and
background runs; src/main/bots/bot-hand-to-bot.ts and src/renderer/src/bot/HandToBotDialog.tsx: hand
to bot; src/renderer/src/bot/panel: the chats and activity panels; src/renderer/src/bot/sidebar: the Bot
group's search, sort options and row activity line). Bot sharing follows Orca's bot sharing and
import (src/shared/bot-package.ts and bot-text-scan.ts: the package's parts, the review and import
views, and the secret, command and hidden-character scan; src/main/bots/sharing: the hashed package
inventory and the allowlist of parts, the SKILL.md cut to its name and description, picture metadata
stripping, the export candidate, the import preview and apply, and OpenClaw and Hermes discovery;
src/renderer/src/bot/sharing: the export, review and import dialogs and the shared-from line). ELO
writes the package to a file through the save dialog instead of Orca's cloud link, and reads another
app's soul, memory and skill documents itself instead of a new Bot's first turn. A Bot's computer
follows Orca's paired computers and computer picker (src/main/bots/bot-computers.ts and
src/renderer/src/bot/sharing/BotComputerPicker.tsx): ELO's computers are this Mac and the ssh hosts
a Bot may use, and its Agent runs there over ELO's ssh runner. The sidebar's activity view
follows Orca's Agents feed and notifications (src/renderer/src/activity: the bell that turns the
sidebar into the feed, threads per Agent session grouped by status with what needs the user first,
unread and mark unread, Clear completed, the ⌘F filter, the machine filter, the hover card with the
Agent's latest reply, and the selected thread's turn read once; src/main/activity and
src/shared/activity.ts: the reply preview, session notifications whose click opens their session,
and the Dock badge).
Worktrees in the sidebar and on the
new-session page follow Orca's worktree model (src/shared/worktrees.ts: the branch derived from a task
name and the shared-directory rules; src/renderer/src/session/worktree-groups.ts: which worktrees show,
ELO's own always and others once shown or worked in; src/renderer/src/session/WorktreeRows.tsx,
WorktreeDeleteDialog.tsx, WorktreeSettingsDialog.tsx and NewWorktreeOptions.tsx: the worktree rows and
hidden-worktrees list, the delete confirmation with preserved branches, the per-repository shared
directories and setup script, and the start-from picker with task and branch names;
src/main/worktrees/worktree-overview.ts: a host's worktrees and their status;
src/main/sessions/session-worktree.ts: start points, task-name branches, shared directories as an APFS
clone or a symlink, and the setup runner). ELO keeps its own sidebar of machines and directories and
its own per-repository settings instead of Orca's worktree-first sidebar and orca.yaml. The per-Bot settings rows, root/subpage grouping and dynamic navigation entries
(src/renderer/src/bot/settings/BotSettingsRows.tsx, BotSettingsRoot.tsx, BotSettingsSubpage.tsx,
bot-settings.css and bot-settings-navigation.tsx) adapt Orca's settings/bots,
components/bots/settings-view and navigation/settings-navigation-bots-sections.ts layout.
Orca is distributed under the MIT License:

    MIT License
    
    Copyright (c) 2026 Lovecast Inc.
    
    Permission is hereby granted, free of charge, to any person obtaining a copy
    of this software and associated documentation files (the "Software"), to deal
    in the Software without restriction, including without limitation the rights
    to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
    copies of the Software, and to permit persons to whom the Software is
    furnished to do so, subject to the following conditions:
    
    The above copyright notice and this permission notice shall be included in all
    copies or substantial portions of the Software.
    
    THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
    IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
    FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
    AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
    LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
    OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
    SOFTWARE.

Terminal settings organization, typography/cursor/pane controls, scroll-speed controls, macOS
Option choices and session-management presentation adapt Orca's settings/terminal/appearance,
TerminalInteractionSection, TerminalAdvancedSection, platform/TerminalMacKeyboardSection and
session-management/ManageSessionsSection (https://github.com/stablyai/orca), MIT License,
Copyright (c) 2026 Lovecast Inc. Mac Option Auto also follows Orca's selected input-source check (ipc/keyboard/macos-keyboard-input-source.ts). ELO retains its own storage, wheel pacing and host/backend lifecycle.

Codex own-hook trust identity, approval reconciliation and position moves in `src/main/hooks/codex-hook-trust.ts` are adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.

OSC 7501 parsing, scanning, bounded records, facets, presentation and managed-hook precedence in `src/shared/program-status/` are adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.

Hook ownership checks and OSC notification history, freshness and invocation boundaries follow Orca's trust and program-status implementation (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.

The floating workspace follow-up adapts Orca's panel elevation, default/maximized bounds, anchored menu behavior and segmented Markdown view controls (MIT, Copyright (c) 2026 Lovecast Inc.).

Embedded browser external cookie import, session-cookie persistence across restarts, incremental refresh and sign-in import banners (`src/main/browser-cookies/`, `src/shared/browser-cookies/`, and `src/renderer/src/workbench/surfaces/Browser*.tsx`) adapt Orca's browser cookie import, CDP cookie store, refresh tracking and sign-in offer flow (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc. ELO adds its own unified `BrowserSessionRuntime`, host-scoped IPC contracts and `AgentBrowserGateway` for MCP/CLI access control.

Live agent rate-limit providers (`src/main/rate-limits`: Claude OAuth usage, Codex app-server/backend usage, Antigravity `agy` CLI usage, Cursor local auth and usage summary, OpenCode Go usage) and the sidebar worktree context menu, lifecycle actions (sleep/wake, mute, unread, status, lineage, project groups, open-in) and unified settings row layout adapt Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.

## Bundled Fonts (SIL Open Font License 1.1)

ELO bundles unmodified Latin variable-font subsets published by Google Fonts (`src/renderer/src/fonts/GoogleSansFlex-latin.woff2` loaded as `"ELO Sans"` and `src/renderer/src/fonts/GoogleSansCode-latin.woff2` loaded as `"Google Sans Code"`). Full license terms are included in `src/renderer/src/fonts/OFL-NOTICE.txt` and reproduced below:

- **Google Sans Flex** (v5.000) — Copyright 2015 Google LLC. All Rights Reserved. https://fonts.google.com/specimen/Google+Sans+Flex
- **Google Sans Code** (v7.001) — Copyright 2026 The Google Sans Code Project Authors. https://github.com/googlefonts/googlesans-code

    SIL OPEN FONT LICENSE Version 1.1 - 26 February 2007

    PREAMBLE
    The goals of the Open Font License (OFL) are to stimulate worldwide
    development of collaborative font projects, to support the font creation
    efforts of academic and linguistic communities, and to provide a free and
    open framework in which fonts may be shared and improved in partnership
    with others.

    The OFL allows the licensed fonts to be used, studied, modified and
    redistributed freely as long as they are not sold by themselves. The
    fonts, including any derivative works, can be bundled, embedded,
    redistributed and/or sold with any software provided that any reserved
    names are not used by derivative works. The fonts and derivatives,
    however, cannot be released under any other type of license. The
    requirement for fonts to remain under this license does not apply
    to any document created using the fonts or their derivatives.

    DEFINITIONS
    "Font Software" refers to the set of files released by the Copyright
    Holder(s) under this license and clearly marked as such. This may
    include source files, build scripts and documentation.

    "Reserved Font Name" refers to any names specified as such after the
    copyright statement(s).

    "Original Version" refers to the collection of Font Software components as
    distributed by the Copyright Holder(s).

    "Modified Version" refers to any derivative made by adding to, deleting,
    or substituting -- in part or in whole -- any of the components of the
    Original Version, by changing formats or by porting the Font Software to a
    new environment.

    "Author" refers to any designer, engineer, programmer, technical
    writer or other person who contributed to the Font Software.

    PERMISSION & CONDITIONS
    Permission is hereby granted, free of charge, to any person obtaining
    a copy of the Font Software, to use, study, copy, merge, embed, modify,
    redistribute, and sell modified and unmodified copies of the Font
    Software, subject to the following conditions:

    1) Neither the Font Software nor any of its individual components,
    in Original or Modified Versions, may be sold by itself.

    2) Original or Modified Versions of the Font Software may be bundled,
    redistributed and/or sold with any software, provided that each copy
    contains the above copyright notice and this license. These can be
    included either as stand-alone text files, human-readable headers or
    in the appropriate machine-readable metadata fields within text or
    binary files as long as those fields can be easily viewed by the user.

    3) No Modified Version of the Font Software may use the Reserved Font
    Name(s) unless explicit written permission is granted by the corresponding
    Copyright Holder. This restriction only applies to the primary font name as
    presented to the users.

    4) The name(s) of the Copyright Holder(s) or the Author(s) of the Font
    Software shall not be used to promote, endorse or advertise any
    Modified Version, except to acknowledge the contribution(s) of the
    Copyright Holder(s) and the Author(s) or with their explicit written
    permission.

    5) The Font Software, modified or unmodified, in part or in whole,
    must be distributed entirely under this license, and must not be
    distributed under any other license. The requirement for fonts to
    remain under this license does not apply to any document created
    using the fonts or their derivatives.

    TERMINATION
    This license becomes null and void if any of the above conditions are
    not met.

    DISCLAIMER
    THE FONT SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND,
    EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF
    MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT
    OF COPYRIGHT, PATENT, TRADEMARK, OR OTHER RIGHT. IN NO EVENT SHALL THE
    COPYRIGHT HOLDER BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY,
    INCLUDING ANY GENERAL, SPECIAL, INDIRECT, INCIDENTAL, OR CONSEQUENTIAL
    DAMAGES, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING
    FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER
    DEALINGS IN THE FONT SOFTWARE.
