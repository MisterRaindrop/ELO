import { posix } from "node:path";
import type { HostRecord } from "../../shared/contracts";
import type { RemoteCommandRunner } from "../remote";
import { HostCommandRunner, outputExcerpt, succeededOrCut } from "../workbench/git-actions/host-command";

// Runs on the selected host. Printing every visited entry before pruning makes directories and
// non-files count toward the walk budget too. Paths are NUL-delimited for names containing newlines.
const listFiles = String.raw`
printf '%s\0' "$PWD"
if [[ $(git rev-parse --is-inside-work-tree 2>/dev/null) == true ]]; then
  exec git ls-files --cached --others --exclude-standard -z
fi
if [[ ! -r . ]]; then echo 'Search directory is not readable.' >&2; exit 1; fi
count=0
find . -mindepth 1 -maxdepth 6 -print0 \( -type d \( -name .git -o -name node_modules -o -name .build -o -name DerivedData -o -name dist -o -name target \) -prune \) 2>/dev/null |
while IFS= read -r -d '' entry; do
  if [[ ! -L "$entry" && -f "$entry" ]]; then printf '%s\0' "${"${entry#./}"}"; fi
  count=$((count + 1))
  if [[ $count -ge 5000 ]]; then break; fi
done
`;

interface MobileFileMatch {
  path: string;
  relativePath: string;
  name: string;
}

function matchRank(candidate: string, query: string): number {
  if (candidate === query) return 0;
  if (candidate.startsWith(query)) return 1;
  if (candidate.includes(query)) return 2;
  let offset = 0;
  for (const character of query) {
    const next = candidate.indexOf(character, offset);
    if (next < 0) return Infinity;
    offset = next + character.length;
  }
  return 3;
}

export class MobileFileSearch {
  private readonly commands: HostCommandRunner;

  constructor(runner: RemoteCommandRunner, private readonly findHost: (id: string) => HostRecord | undefined) {
    this.commands = new HostCommandRunner(runner);
  }

  async search(value: unknown): Promise<{ files: MobileFileMatch[] }> {
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid file search request");
    const { hostId, directory, query, limit = 40 } = value as Record<string, unknown>;
    if (typeof hostId !== "string" || !hostId.trim() || Buffer.byteLength(hostId) > 256 || hostId.includes("\0")) throw new Error("Invalid host ID");
    const host = this.findHost(hostId);
    if (!host) throw new Error("File search host not found. Refresh the host list.");
    if (typeof directory !== "string" || !directory.startsWith("/") || Buffer.byteLength(directory) > 4_096 || /[\0\r\n]/u.test(directory)) {
      throw new Error("Invalid file search directory");
    }
    if (typeof query !== "string" || Buffer.byteLength(query) > 1_024 || query.includes("\0")) throw new Error("Invalid file search query");
    if (typeof limit !== "number" || !Number.isSafeInteger(limit) || limit < 1) throw new Error("Invalid file search limit");
    const needle = query.trim().toLowerCase();
    if (!needle) return { files: [] };

    const result = await this.commands.run(host, {
      cwd: directory, argv: ["bash", "-c", listFiles], timeoutMs: 15_000, outputLimitBytes: 4 * 1024 * 1024,
    });
    if (!succeededOrCut(result)) throw new Error(`File search failed. ${outputExcerpt(result) || `Exit code ${result.exitCode}`}`);
    const records = result.stdout.split("\0");
    records.pop(); // Discard the empty terminator or a record cut by the output limit.
    const [root, ...paths] = records;
    if (!root?.startsWith("/")) throw new Error("File search did not return a directory.");

    const matches = [];
    for (const relativePath of new Set(paths)) {
      const name = posix.basename(relativePath);
      const rank = Math.min(matchRank(name.toLowerCase(), needle), matchRank(relativePath.toLowerCase(), needle));
      if (Number.isFinite(rank)) matches.push({ rank, relativePath, name });
    }
    matches.sort((a, b) => a.rank - b.rank || a.relativePath.length - b.relativePath.length || a.relativePath.localeCompare(b.relativePath));
    return { files: matches.slice(0, Math.min(limit, 100)).map(({ relativePath, name }) => ({ path: posix.join(root, relativePath), relativePath, name })) };
  }
}
