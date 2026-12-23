import { randomUUID } from "node:crypto";
import type { HostRecord } from "../../shared/contracts";
import { redactVoiceSecrets } from "../../shared/voice";
import type { RemoteCommandRunner } from "../remote";
import { readLocalProject } from "./local-project-reader";

export type ProjectOperation = "inspect" | "list_files" | "read_file" | "search_text";

// Fixed read-only file operations for SSH projects; local-project-reader.ts runs the same rules on
// this Mac. Neither model text nor file names are interpolated into those shell commands.
export const projectReaderScript = String.raw`
import os, sys, json, stat, time
request = json.loads(sys.stdin.read(65536))
root = os.path.realpath(os.path.expanduser(request['root']))
blocked_dirs = {'.git','.ssh','.gnupg','node_modules','vendor','.venv','venv','dist','out','build','.cache','.next'}
blocked_names = {'.npmrc','.netrc','.pypirc','.aws','.azure','credentials','credentials.json','secrets.json','secrets.yaml','secrets.yml','id_rsa','id_ed25519'}
deadline = time.monotonic() + 4
def permitted(name):
    n = name.lower()
    return n not in blocked_dirs and n not in blocked_names and not n.startswith('.env') and not n.endswith(('.pem','.key','.p12','.pfx','.keystore'))
def within(path):
    return os.path.commonpath([root, os.path.realpath(path)]) == root
def resolve(relative):
    if not isinstance(relative,str) or '\x00' in relative or os.path.isabs(relative):
        raise ValueError('Use a path relative to the selected project')
    parts = relative.split('/')
    if any(p == '..' or (p not in ('','.') and not permitted(p)) for p in parts):
        raise ValueError('This path is outside the readable project scope')
    path = root
    for part in parts:
        path = os.path.join(path,part)
        if os.path.islink(path): raise ValueError('Symbolic links are not read')
    if not within(path): raise ValueError('Path is outside the selected project')
    return path
def read(path):
    fd = os.open(path, os.O_RDONLY | os.O_NONBLOCK | getattr(os,'O_NOFOLLOW',0))
    with os.fdopen(fd,'rb') as f:
        info = os.fstat(f.fileno())
        if not stat.S_ISREG(info.st_mode) or info.st_size > 196608: return None
        data = f.read(196609)
    if len(data)>196608 or b'\x00' in data: return None
    try: return data.decode('utf-8')
    except UnicodeDecodeError: return None
try:
    if root == '/' or not os.path.isdir(root): raise ValueError('Select an existing project directory')
    operation = request['operation']
    if operation == 'inspect':
        result = {'root':root}
    elif operation == 'read_file':
        path = resolve(request.get('path',''))
        content = read(path)
        if content is None: raise ValueError('File is binary or exceeds 192 KiB')
        lines = content.splitlines()
        start = max(1,min(100000,int(request.get('start',1))))
        count = max(1,min(160,int(request.get('count',100))))
        result = {'path':os.path.relpath(path,root),'totalLines':len(lines),'text':'\n'.join(str(i+1)+': '+line for i,line in enumerate(lines) if start-1<=i<start-1+count)[:14000]}
    elif operation in ('list_files','search_text'):
        base = resolve(request.get('path',''))
        query = str(request.get('query',''))[:200]
        if operation == 'search_text' and not query: raise ValueError('Search text is required')
        results=[]; scanned=0; read_bytes=0; truncated=False
        for directory, dirs, files in os.walk(base, followlinks=False):
            dirs[:] = sorted(d for d in dirs if permitted(d) and not os.path.islink(os.path.join(directory,d)))
            for name in sorted(files):
                path=os.path.join(directory,name)
                if not permitted(name) or os.path.islink(path) or not within(path): continue
                scanned+=1
                if scanned>1500 or time.monotonic()>deadline or read_bytes>8388608:
                    truncated=True; break
                relative=os.path.relpath(path,root)
                if operation=='list_files': results.append(relative)
                else:
                    try: content=read(path)
                    except OSError: continue
                    if content is None: continue
                    read_bytes+=len(content)
                    for i,line in enumerate(content.splitlines()):
                        if query.lower() in line.lower():
                            results.append({'path':relative,'line':i+1,'text':line[:360]})
                            if len(results)>=60: break
                if len(results)>=(300 if operation=='list_files' else 60): truncated=True; break
            if truncated: break
        result={'entries':results,'truncated':truncated,'scanned':scanned}
    else: raise ValueError('Unknown read operation')
    print(json.dumps(result,ensure_ascii=False))
except (ValueError, OSError, KeyError) as error:
    print(json.dumps({'error':str(error)},ensure_ascii=False))
`;

export class ProjectReader {
  constructor(private readonly ssh: RemoteCommandRunner) {}

  async runCommand(root: string, host: HostRecord, command: string, signal?: AbortSignal): Promise<Record<string, unknown>> {
    if (!root.startsWith("/") || root === "/" || !command.trim() || command.length > 8_000) {
      throw new Error("远程命令或项目目录无效。");
    }
    signal?.throwIfAborted();
    const marker = `__MOSHI_VOICE_EXIT_${randomUUID()}__`;
    const result = await this.ssh.run(host,
      ["sh", "-c", 'cd "$1" || exit 2; shift; sh -lc "$1"; code=$?; printf "\\n%s%s\\n" "$2" "$code"', "moshi-voice-command", root, command, marker],
      { timeoutMs: 120_000, signal });
    signal?.throwIfAborted();
    const boundary = result.stdout.lastIndexOf(`\n${marker}`);
    const status = boundary >= 0 ? result.stdout.slice(boundary + marker.length + 1).trim() : "";
    if (!/^\d+$/u.test(status)) throw new Error("远程命令没有返回退出状态，请检查连接后重试。");
    const stdout = result.stdout.slice(0, boundary);
    return { exitCode: Number(status), stdout: redactVoiceSecrets(stdout.slice(-24_000)),
      stderr: redactVoiceSecrets(result.stderr.slice(-8_000)), truncated: stdout.length > 24_000 || result.stderr.length > 8_000 };
  }

  async run(
    root: string,
    host: HostRecord | undefined,
    operation: ProjectOperation,
    args: Record<string, unknown> = {},
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    signal?.throwIfAborted();
    const request = { ...args, root, operation };
    // On this Mac the reader runs in Node: a fresh Mac has no Python 3 until developer tools are installed.
    const output = host
      ? (await this.ssh.run(host, ["python3", "-c", projectReaderScript], { stdin: JSON.stringify(request), timeoutMs: 12_000 })).stdout
      : JSON.stringify(await readLocalProject(request));
    signal?.throwIfAborted();
    let result: Record<string, unknown>;
    try {
      const redact = (value: unknown): unknown => typeof value === "string" ? redactVoiceSecrets(value)
        : Array.isArray(value) ? value.map(redact)
        : value && typeof value === "object" ? Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, redact(entry)])) : value;
      result = redact(JSON.parse(output)) as Record<string, unknown>;
    }
    catch { throw new Error("项目读取失败，请确认该主机可运行 Python 3。"); }
    if (typeof result.error === "string") throw new Error(result.error);
    return result;
  }
}
