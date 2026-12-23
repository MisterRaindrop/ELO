const { createHash, randomUUID } = require("node:crypto");
const { readFileSync, renameSync, rmSync, statSync, writeFileSync } = require("node:fs");
const { join } = require("node:path");

// The Moshi daemon draws its snapshots with @xterm/addon-serialize 0.15.0-beta.330 (installed
// under the alias @xterm/addon-serialize-daemon), carrying Orca's fixes for wide characters,
// trailing background colour, OSC 8 links and bold/dim. Orca keeps the same patch in
// config/patches (MIT, Copyright (c) 2026 Lovecast Inc.). The front end keeps 0.13 untouched.
//
// Pin each published file and its patched result, including the source and source maps.
// A rerun can finish an interrupted install when every file matches one of those hashes.
const root = join(__dirname, "..");
const installedDirectory = join(root, "node_modules", "@xterm", "addon-serialize-daemon");
const bundledPatch = join(root, "patches", "@xterm__addon-serialize@0.15.0-beta.330.patch");
const expectedVersion = "0.15.0-beta.330";
const checkedFiles = [
  {
    file: "lib/addon-serialize.js",
    published: "721f199cc7834dab9c9807303be1391333a932a60d67d7770e29eb214f2ec515",
    patched: "5261e404a962d60b6e3c76dcf4acc231244a0d2aaa8520b5e4c2d1e60bea5b08",
  },
  {
    file: "lib/addon-serialize.js.map",
    published: "0f1a5d30d7e452573a39a4a49b74220f112c981a7aa9f92dd1cffcca0267c3a0",
    patched: "244b6a43aa6bd65d98e6440e6e456e67db91126ededa971e0976a55bbe9cc01b",
  },
  {
    file: "lib/addon-serialize.mjs",
    published: "a8a7c0c19dabe32067eb84435c4312f53dd0eb92e0192bac2002afecd97ddea2",
    patched: "17f653ba90684cd10b77569087d9f629bc8c2e2e351f3f8bf7b3fa85ef4344c3",
  },
  {
    file: "lib/addon-serialize.mjs.map",
    published: "da2e42f1a2e4955b9c8408f71b11e858e03fe2e6ea95d6eef04623ea56a8e049",
    patched: "1f1f17987a4293b0f630ebf527b330fbb2186747472ac23e23c8782ff00dc933",
  },
  {
    file: "src/SerializeAddon.ts",
    published: "d22fb3ec90d4a68cc9d3c6b54db542299765cd4daf3a607325ac4b6576bd945e",
    patched: "dc61eb38bb3100c958977a3356bc6ecac56fc8e0fc9bd94bc88c8967470b252a",
  },
];

function hashOf(content) {
  return createHash("sha256").update(content).digest("hex");
}

function applyHunks(content, hunks, file) {
  // Keep line endings in the anchors, including the absence of a final newline.
  const lines = content.match(/[^\n]*\n|[^\n]+$/gu) ?? [];
  const output = [];
  let cursor = 0;
  for (const hunk of hunks) {
    const [header, ...edits] = hunk.replace(/\n$/u, "").split("\n");
    const range = /^-(\d+)(?:,(\d+))? \+\d+(?:,(\d+))? @@(?: .*)?$/u.exec(header);
    if (!range) throw new Error(`${file}: invalid patch hunk header`);
    const [, oldLine, oldCount = "1", newCount = "1"] = range;
    const start = Number(oldLine) - (oldCount === "0" ? 0 : 1);
    const before = [];
    const after = [];
    for (let index = 0; index < edits.length; index += 1) {
      const [prefix] = edits[index];
      if (prefix !== " " && prefix !== "-" && prefix !== "+") {
        throw new Error(`${file}: invalid patch line in hunk at line ${oldLine}`);
      }
      const noNewline = edits[index + 1] === "\\ No newline at end of file";
      const line = edits[index].slice(1) + (noNewline ? "" : "\n");
      if (prefix !== "+") before.push(line);
      if (prefix !== "-") after.push(line);
      if (noNewline) index += 1;
    }
    const end = start + before.length;
    if (before.length !== Number(oldCount) || after.length !== Number(newCount)
        || start < cursor || end > lines.length
        || before.some((line, index) => line !== lines[start + index])) {
      throw new Error(`${file}: patch context does not match at line ${oldLine}`);
    }
    output.push(lines.slice(cursor, start).join(""), after.join(""));
    cursor = end;
  }
  output.push(lines.slice(cursor).join(""));
  return output.join("");
}

function patchAddonSerialize(directory = installedDirectory, { patchFile = bundledPatch, files = checkedFiles } = {}) {
  if (!statSync(directory, { throwIfNoEntry: false })) return "omitted";
  const { version } = JSON.parse(readFileSync(join(directory, "package.json"), "utf8"));
  if (version !== expectedVersion) {
    throw new Error(`Expected @xterm/addon-serialize-daemon ${expectedVersion}, found ${version}`);
  }

  const entries = files.map(({ file, published, patched }) => {
    const path = join(directory, file);
    const content = readFileSync(path);
    const digest = hashOf(content);
    if (digest !== published && digest !== patched) {
      throw new Error(`${file}: unexpected SHA-256 ${digest} (expected published ${published} or patched ${patched})`);
    }
    return { file, path, content, patched, needsPatch: digest === published };
  });
  if (!entries.some(({ needsPatch }) => needsPatch)) return "already patched";

  // Git may check out the patch with CRLF on Windows. The npm tarball bytes stay the same.
  const patch = readFileSync(patchFile, "utf8").replace(/\r\n/gu, "\n");
  const [preamble, ...sections] = patch.split(/^diff --git /mu);
  if (preamble || sections.length !== entries.length) {
    throw new Error(`${patchFile}: unexpected file list in patch`);
  }
  const updates = [];
  for (const [index, { file, path, content, patched, needsPatch }] of entries.entries()) {
    const [header, ...hunks] = sections[index].split(/^@@ /mu);
    const [paths, , from, to] = header.split("\n");
    if (paths !== `a/${file} b/${file}` || from !== `--- a/${file}` || to !== `+++ b/${file}` || !hunks.length) {
      throw new Error(`${patchFile}: expected patch for ${file}`);
    }
    if (!needsPatch) continue;
    const output = applyHunks(content.toString("utf8"), hunks, file);
    const digest = hashOf(output);
    if (digest !== patched) {
      throw new Error(`${file}: patch produced SHA-256 ${digest} (expected ${patched})`);
    }
    updates.push({ path, output });
  }

  // Preflight every file before replacing any of them. Each rename is atomic.
  for (const { path, output } of updates) {
    const temporary = `${path}.${randomUUID()}.tmp`;
    try {
      writeFileSync(temporary, output, { flag: "wx", mode: statSync(path).mode & 0o777 });
      renameSync(temporary, path);
    } finally {
      rmSync(temporary, { force: true });
    }
  }
  return "patched";
}

module.exports = { patchAddonSerialize };

if (require.main === module) {
  try {
    patchAddonSerialize();
  } catch (error) {
    console.error(`[patch-xterm-daemon] ${error.message}`);
    process.exitCode = 1;
  }
}
