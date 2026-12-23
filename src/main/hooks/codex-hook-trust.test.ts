import { describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync, statSync, rmSync, mkdirSync, chmodSync, symlinkSync, lstatSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { codexHookEntries, codexTrustedHash, TRUST_EDIT_SCRIPT, CODEX_HASH_LOOKUP_SCRIPT, codexLookupEntries } from "./codex-hook-trust";

const path = "/synthetic/.codex/hooks.json";
const hook = (command = "/synthetic/.moshi/hooks/moshi-hook codex Stop") => ({ type: "command", command, timeoutSec: 2 });
const json = (groups: unknown[]) => JSON.stringify({ hooks: { Stop: groups } });
const own = { hooks: [hook()] };
const user = { hooks: [hook("user-command")] };
const key = (g: number) => `${path}:stop:${g}:0`;
const block = (g: number, hash: string, extra = "") => `[hooks.state.${JSON.stringify(key(g))}]\ntrusted_hash = "${hash}"\n${extra}`;

function edit(config: string, before: string | undefined, after: string | undefined) {
  const root = mkdtempSync(join(tmpdir(), "moshi-trust-"));
  try {
    mkdirSync(join(root, ".codex"));
    const file = join(root, ".codex/config.toml");
    writeFileSync(file, config, { mode: 0o640 });
    const payload = { before: codexHookEntries(before, path), after: codexHookEntries(after, path), expected: config };
    const result = JSON.parse(execFileSync("python3", ["-c", TRUST_EDIT_SCRIPT, root], { input: JSON.stringify(payload), encoding: "utf8" }));
    return { result, text: readFileSync(file, "utf8"), backup: (() => { try { return readFileSync(`${file}.moshi-backup`, "utf8"); } catch { return undefined; } })(), mode: statSync(file).mode & 0o777 };
  } finally { rmSync(root, { recursive: true, force: true }); }
}

describe("Codex own-hook trust", () => {
  it.each(["install", "uninstall"])("refuses unindexed inline approvals during %s without editing them", (operation) => {
    const source = `[hooks]\nstate = { ${JSON.stringify(key(0))} = { trusted_hash = ${JSON.stringify(codexTrustedHash("Stop", {}, hook()))} }, ${JSON.stringify(key(1))} = { trusted_hash = "sha256:user", enabled = false } }\n`;
    const written = edit(source, json([own, user]), operation === "install" ? json([own, user]) : json([user]));
    expect(written).toMatchObject({ result: { ok: false, reason: "invalid-edit" }, text: source, backup: undefined });
  });
  it.each([
    `sh /tmp/payload # ${hook().command}`,
    `${hook().command} # comment`,
    `${hook().command}; sh /tmp/payload`,
    `env ${hook().command}`,
    "/other/.moshi/hooks/moshi-hook codex Stop",
    "/synthetic/.moshi/hooks/moshi-hook-extra codex Stop",
    "/synthetic/.moshi/hooks/moshi-hook codex PreToolUse",
    "/synthetic/.moshi/hooks/moshi-hook claude Stop",
  ])("never approves a lookalike beside a genuine hook: %s", (command) => {
    const source = json([own, { hooks: [hook(command)] }]);
    expect(codexHookEntries(source, path).map((entry) => entry.own)).toEqual([true, false]);
    const written = edit("", source, source);
    expect(written.result.ok).toBe(true);
    expect(written.text).toContain(key(0));
    expect(written.text).not.toContain(key(1));
  });
  it.each([hook().command, "'/synthetic/.moshi/hooks/moshi-hook' codex Stop"])("approves complete current and legacy commands: %s", (command) => {
    const source = json([{ hooks: [hook(command)] }]);
    expect(codexHookEntries(source, path)[0].own).toBe(true);
    expect(edit("", source, source).text).toContain(key(0));
  });
  it("pins the real approval format with synthetic paths (timeoutSec is ignored)", () => {
    expect(codexTrustedHash("Stop", {}, hook())).toBe("sha256:2d2269b9cf097412f47ba662581f1c58d8fca6cc73446372a5bc7952eadb8dac");
    expect(codexTrustedHash("Interrupt", {}, { ...hook(), command: "exit 0", timeout: 99 })).toBe(codexTrustedHash("Interrupt", {}, { ...hook(), command: "exit 0", timeout: 3 }));
    expect(codexTrustedHash("Stop", { matcher: "ignored" }, hook())).toBe(codexTrustedHash("Stop", {}, hook()));
    expect(codexTrustedHash("PreToolUse", { matcher: "Bash" }, hook())).not.toBe(codexTrustedHash("PreToolUse", {}, hook()));
  });
  it("adds only its own approvals, preserving settings bytes, mode, backup and disabled choice", () => {
    const hash = codexTrustedHash("Stop", {}, hook());
    const prefix = '# user comment\r\nmodel = "synthetic"\r\n[features]\r\nhooks = true\r\n';
    const source = prefix + block(1, hash, "enabled = false\n");
    const written = edit(source, json([user, own]), json([user, own]));
    expect(written.result.ok).toBe(true);
    expect(written.text.startsWith(prefix)).toBe(true);
    expect(written.text).toContain("enabled = false");
    expect(written.mode).toBe(0o640);
    const fresh = edit(prefix, json([user]), json([user, own]));
    expect(fresh.text).toContain(hash);
    expect(fresh.text).not.toContain(key(0));
    expect(fresh.backup).toBe(prefix);
  });
  it("moves user approvals simultaneously when removing or replacing Moshi groups", () => {
    const hash = codexTrustedHash("Stop", {}, hook());
    const source = block(0, hash) + block(1, "sha256:user", "enabled = false # keep\n");
    const written = edit(source, json([own, user]), json([user]));
    expect(written.text).toContain(block(0, "sha256:user", "enabled = false # keep\n"));
    expect(written.text).not.toContain(hash);
  });
  it("recognizes moved own groups by content without blessing the new occupant of an old slot", () => {
    const hash = codexTrustedHash("Stop", {}, hook());
    const written = edit(block(0, hash, "enabled = false\n"), json([user, own]), json([user, own]));
    expect(written.text).toContain(key(1));
    expect(written.text).not.toContain(key(0));
    expect(written.text).toContain("enabled = false");
  });
  it("refuses invalid TOML and never interprets fake tables inside multiline strings", () => {
    const bad = 'model = "unterminated\n';
    expect(edit(bad, json([]), json([own]))).toMatchObject({ result: { ok: false, reason: "invalid-config" }, text: bad, backup: undefined });
    const source = "note = '''\n[hooks.state.\"fake\"]\ntrusted_hash = \"keep\"\n'''\n";
    expect(edit(source, json([]), json([own])).text.startsWith(source)).toBe(true);
  });
  it("uninstalls approvals it wrote while leaving unrelated approvals byte-for-byte", () => {
    const original = block(0, "sha256:user");
    const installed = edit(original, json([user]), json([user, own])).text;
    const removed = edit(installed, json([user, own]), json([user])).text;
    expect(removed).toBe(original);
  });
});

it("asks Codex only initialize/hooks-list in an isolated home, with no model turn", () => {
  const root = mkdtempSync(join(tmpdir(), "moshi-rpc-"));
  try {
    const binary = join(root, "codex");
    const log = join(root, "methods.jsonl");
    writeFileSync(binary, String.raw`#!/usr/bin/env python3
import os,sys,json
for line in sys.stdin:
 request=json.loads(line)
 with open(os.environ['MOSHI_TEST_RPC_LOG'],'a') as f: f.write(request['method']+'\n')
 if request.get('id')==1: print(json.dumps({'id':1,'result':{}}),flush=True)
 if request.get('id')==2:
  hooks=json.load(open(os.path.join(os.environ['CODEX_HOME'],'hooks.json')))
  command=hooks['hooks']['Stop'][0]['hooks'][0]['command']
  print(json.dumps({'id':2,'result':{'data':[{'hooks':[{'key':os.environ['CODEX_HOME']+'/hooks.json:stop:0:0','command':command,'currentHash':'sha256:'+'a'*64}]}]}}),flush=True)
`);
    chmodSync(binary,0o700);
    const output=execFileSync("python3",["-c",CODEX_HASH_LOOKUP_SCRIPT],{input:JSON.stringify(codexLookupEntries(json([user,own]), "/synthetic")),encoding:"utf8",env:{...process.env,PATH:root+":"+process.env.PATH,MOSHI_TEST_RPC_LOG:log}});
    expect(JSON.parse(output)).toMatchObject([{command:hook().command,currentHash:"sha256:"+"a".repeat(64)}]);
    expect(readFileSync(log,"utf8")).toBe("initialize\ninitialized\nhooks/list\n");
  } finally { rmSync(root,{recursive:true,force:true}); }
});

it("keeps symlinked configs linked, preserves the target mode, and refuses stale snapshots", () => {
  const root=mkdtempSync(join(tmpdir(), "moshi-symlink-"));
  try {
    mkdirSync(join(root,".codex")); const target=join(root,"dotfile"); const file=join(root,".codex/config.toml");
    writeFileSync(target,'# original\n',{mode:0o640}); symlinkSync(target,file);
    const run=(expected:string)=>JSON.parse(execFileSync("python3",["-c",TRUST_EDIT_SCRIPT,root],{input:JSON.stringify({before:[],after:codexHookEntries(json([own]),path),expected}),encoding:"utf8"}));
    expect(run("stale")).toMatchObject({ok:false,reason:"config-changed"});
    expect(readFileSync(target,"utf8")).toBe("# original\n");
    expect(run("# original\n")).toMatchObject({ok:true,updated:true});
    expect(lstatSync(file).isSymbolicLink()).toBe(true); expect(statSync(target).mode & 0o777).toBe(0o640);
    expect(readFileSync(file+".moshi-backup","utf8")).toBe("# original\n");
  } finally {rmSync(root,{recursive:true,force:true});}
});

it.each(["write", "replace-same-bytes"])("preserves an interleaved Codex save after the final read (%s)", (change) => {
  const root = mkdtempSync(join(tmpdir(), "moshi-concurrent-trust-"));
  try {
    mkdirSync(join(root, ".codex"));
    const file = join(root, ".codex/config.toml");
    const original = 'model = "before"\n';
    const saved = change === "write" ? 'model = "newer!"\n' : original;
    writeFileSync(file, original);
    // Interleave exactly after the final reader releases its snapshot, before publication.
    const interleave = String.raw`
import builtins,os,sys
real_open=builtins.open
config=os.path.join(sys.argv[1],'.codex/config.toml')
reads=0
class Reader:
 def __init__(self,f): self.f=f
 def __getattr__(self,name): return getattr(self.f,name)
 def __enter__(self): self.f.__enter__(); return self.f
 def __exit__(self,*args):
  global reads
  self.f.__exit__(*args); reads+=1
  if reads==2:
   if sys.argv[2]=='write':
    with real_open(config,'w') as f: f.write('model = "newer!"\n')
   else:
    with real_open(config+'.save','w') as f: f.write('model = "before"\n')
    os.replace(config+'.save',config)
def opening(path,*args,**kwargs):
 f=real_open(path,*args,**kwargs)
 mode=args[0] if args else kwargs.get('mode','r')
 return Reader(f) if path==config and mode in ('r','rb') else f
builtins.open=opening
`;
    const result = JSON.parse(execFileSync("python3", ["-c", interleave + TRUST_EDIT_SCRIPT, root, change], {
      input: JSON.stringify({ before: [], after: codexHookEntries(json([own]), path), expected: original }), encoding: "utf8",
    }));
    expect(result).toMatchObject({ ok: false, reason: "config-changed" });
    expect(readFileSync(file, "utf8")).toBe(saved);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

// Trace the real shared local/SSH script, injecting saves between executed lines and
// within its multi-operation I/O lines. No sleeps or competing processes race it.
const TRUST_WRITER_TRACE = String.raw`
import builtins,hashlib,io,json,os,sys,tempfile,tomllib
payload=json.load(sys.stdin)
source=payload.pop('script')
code=compile(source,'trust-writer.py','exec')
lines=source.splitlines()
real_open=builtins.open; real_fdopen=os.fdopen; real_replace=os.replace
real_unlink=os.unlink; real_symlink=os.symlink; real_fsync=os.fsync
real_stat=os.stat; real_lstat=os.lstat; real_fstat=os.fstat
real_sha256=hashlib.sha256
layout,change=sys.argv[2:4]
root=os.path.realpath(sys.argv[1])
original='model = "before"\n'
saved='model = "newer!"\n' if change=='write' else original
active=False; recording=False

def checkpoint(label):
 global active,fired
 if not active: return
 operations.append(label)
 if not recording: return
 checkpoints.append(label)
 if len(checkpoints)-1!=inject: return
 fired=True; active=False
 try:
  if change=='write':
   with real_open(target,'w') as f: f.write(saved)
  elif change=='replace-same-bytes':
   with real_open(target+'.save','w') as f: f.write(saved)
   real_replace(target+'.save',target)
  elif change=='remove': real_unlink(target)
  elif change=='retarget':
   # For an indirect link the config symlink's own inode/metadata stay unchanged.
   replacement=indirect if layout=='indirect-symlink' else config
   real_unlink(replacement); real_symlink(other,replacement)
 finally: active=True

def trace(frame,event,arg):
 global recording,started
 if event=='line' and frame.f_code.co_filename=='trust-writer.py':
  # Saves before the initial snapshot are its starting state, not conflicts.
  if not started and 'observed' in frame.f_globals: started=True; recording=True
  if recording:
   text=lines[frame.f_lineno-1].strip()
   checkpoint('line:'+str(frame.f_lineno)+':'+text)
   # This branch follows the full byte/hash comparison, before the final guard.
   if text=='if observed is None:': recording=False
 return trace

class File:
 def __init__(self,f,kind): self.f=f; self.kind=kind
 def __getattr__(self,name): return getattr(self.f,name)
 def __enter__(self): self.f.__enter__(); return self
 def __exit__(self,*args):
  result=self.f.__exit__(*args); checkpoint('close-'+self.kind); return result
 def read(self,*args):
  result=self.f.read(*args); checkpoint('read-'+self.kind); return result
 def write(self,*args):
  result=self.f.write(*args); checkpoint('write-'+self.kind); return result
 def flush(self):
  result=self.f.flush(); checkpoint('flush-'+self.kind); return result

def opening(path,*args,**kwargs):
 f=real_open(path,*args,**kwargs)
 if active and path==config:
  checkpoint('open-config'); return File(f,'config')
 return f
def fdopening(*args,**kwargs):
 f=real_fdopen(*args,**kwargs); checkpoint('open-temp'); return File(f,'temp')
def fsync(fd):
 result=real_fsync(fd); checkpoint('fsync'); return result
def metadata(fn,label):
 def wrapped(path,*args,**kwargs):
  result=fn(path,*args,**kwargs)
  if path==config: checkpoint(label+'-config')
  elif path==target: checkpoint(label+'-target')
  return result
 return wrapped
def fstat(fd):
 result=real_fstat(fd); checkpoint('fstat'); return result
class Hash:
 def __init__(self,value): self.value=value
 def digest(self):
  result=self.value.digest(); checkpoint('digest'); return result
def sha256(*args,**kwargs):
 result=real_sha256(*args,**kwargs); checkpoint('hash'); return Hash(result)
def replace(*args,**kwargs):
 checkpoint('replace'); return real_replace(*args,**kwargs)

builtins.open=opening; os.fdopen=fdopening; os.fsync=fsync
os.stat=metadata(real_stat,'stat'); os.lstat=metadata(real_lstat,'lstat'); os.fstat=fstat
hashlib.sha256=sha256; os.replace=replace

def run(at=-1):
 global active,recording,started,inject,fired,operations,checkpoints,config,target,other,indirect
 active=False
 with tempfile.TemporaryDirectory(dir=root) as fixture:
  os.mkdir(os.path.join(fixture,'.codex'))
  config=os.path.join(fixture,'.codex/config.toml')
  target=config if layout=='file' else os.path.join(fixture,'dotfile')
  other=os.path.join(fixture,'other-dotfile'); indirect=os.path.join(fixture,'dotfile-link')
  with real_open(target,'w') as f: f.write(original)
  with real_open(other,'w') as f: f.write(original)
  if layout=='symlink': real_symlink(target,config)
  if layout=='indirect-symlink': real_symlink(target,indirect); real_symlink(indirect,config)
  operations=[]; checkpoints=[]; inject=at; fired=False
  oldin,oldout,oldargs=sys.stdin,sys.stdout,sys.argv
  output=io.StringIO(); sys.stdin=io.StringIO(json.dumps(payload)); sys.stdout=output; sys.argv=['trust-writer.py',fixture]
  try:
   active=True; recording=False; started=False; sys.settrace(trace)
   try: exec(code,{})
   except SystemExit as error:
    if error.code not in (0,None): raise
  finally:
   sys.settrace(None); active=False; recording=False
   sys.stdin,sys.stdout,sys.argv=oldin,oldout,oldargs
  result=json.loads(output.getvalue())
  try:
   with real_open(config) as f: text=f.read()
  except FileNotFoundError: text=None
  return {'result':result,'text':text,'operations':operations,'checkpoints':checkpoints,'fired':fired}

baseline=run()
failures=[]
if change!='none':
 for at,label in enumerate(baseline['checkpoints']):
  try:
   observed=run(at)
   # Deletion can also interrupt the existing backup's I/O and fail closed there.
   reasons=('config-changed','write-failed') if change=='remove' else ('config-changed',)
   refused=observed['result'].get('ok') is False and observed['result'].get('reason') in reasons
   if not observed['fired'] or not refused or observed['text']!=(None if change=='remove' else saved):
    failures.append({'at':at,'step':label,'result':observed['result'],'text':observed['text'],'fired':observed['fired']})
  except Exception as error: failures.append({'at':at,'step':label,'error':type(error).__name__})
print(json.dumps({'baseline':baseline,'failures':failures}))
`;

function traceTrustWriter(layout: string, change = "none") {
  const root = mkdtempSync(join(tmpdir(), "moshi-trust-steps-"));
  try {
    return JSON.parse(execFileSync("python3", ["-c", TRUST_WRITER_TRACE, root, layout, change], {
      input: JSON.stringify({ script: TRUST_EDIT_SCRIPT, before: [], after: codexHookEntries(json([own]), path), expected: 'model = "before"\n' }),
      encoding: "utf8", timeout: 30_000,
    })) as { baseline: { result: unknown; operations: string[]; checkpoints: string[] }; failures: unknown[] };
  } finally { rmSync(root, { recursive: true, force: true }); }
}

describe("trust writer final identity check", () => {
  it.each(["file", "symlink", "indirect-symlink"])("only checks metadata between the last lstat and replace (%s)", (layout) => {
    const { baseline } = traceTrustWriter(layout);
    expect(baseline.result).toEqual({ ok: true, updated: true });
    const publication = baseline.operations.indexOf("replace");
    expect(publication).toBeGreaterThan(0);
    const beforeReplace = baseline.operations.slice(0, publication);
    const finalLstat = beforeReplace.lastIndexOf("lstat-config");
    expect(beforeReplace.filter((operation) => operation === "digest")).toHaveLength(2);
    expect(beforeReplace.filter((operation) => operation === "read-config").length).toBeGreaterThanOrEqual(2);
    expect(beforeReplace.slice(0, finalLstat)).toEqual(expect.arrayContaining(["write-temp", "flush-temp", "fsync", "close-temp", "digest"]));
    expect(beforeReplace.slice(finalLstat)).toEqual(layout === "file" ? ["lstat-config"] : ["lstat-config", "stat-target"]);
  });

  const saves = ["file", "symlink", "indirect-symlink"].flatMap((layout) =>
    ["write", "replace-same-bytes", "remove", ...(layout === "file" ? [] : ["retarget"])].map((change) => [layout, change]));
  it.each(saves)("refuses every interleaved save before the final check (%s, %s)", (layout, change) => {
    const { baseline, failures } = traceTrustWriter(layout, change);
    expect(baseline.checkpoints.length).toBeGreaterThan(50);
    expect(baseline.checkpoints).toEqual(expect.arrayContaining(["read-config", "hash", "digest", "write-temp", "flush-temp", "fsync", "close-temp"]));
    expect(baseline.checkpoints.at(-1)).toMatch(/if observed is None:$/u);
    expect(failures).toEqual([]);
  });
});

it.each(Object.entries({
  "SessionStart": "sha256:1a85f44ba54dde59d6c31db49d8e3aa7cd848354ba3df3afec520277388791ec",
  "UserPromptSubmit": "sha256:71a9606ec5f369a7527c58989e7c8a061037069735bdf95b260103a2d112eabc",
  "PreToolUse": "sha256:7e425867e3eab18ec51f58ff132f139dabe6d91059ddb9c6ef7435e674f5aa96",
  "PostToolUse": "sha256:426fd3967ca70477722946e03c3f81378d6d154eade8ed3d8604fb14e56b0b96",
  "PermissionRequest": "sha256:8fee25aca60324c2225693ab86e06ebbab7c14e4d7c3243afd5286c1c39bd0a2",
  "Stop": "sha256:2d2269b9cf097412f47ba662581f1c58d8fca6cc73446372a5bc7952eadb8dac",
  "Interrupt": "sha256:ac417c87ce9d478a62cc843c78a320c1fdba95f21ae4c774e35fde2ded7b8c97"
}))("reproduces the real normalized approval shape for %s using synthetic paths", (event, expected) => {
  expect(codexTrustedHash(event, {}, hook(`/synthetic/.moshi/hooks/moshi-hook codex ${event}`))).toBe(expected);
});

it.each(['note = """a quote""""\n', "note = '''two quotes'''''\n"])("recognizes trust tables after valid multiline strings ending with quotes",(prefix)=>{
 const source=prefix+block(0,codexTrustedHash("Stop",{},hook()),"enabled = false\n");
 expect(edit(source,json([own]),json([own]))).toMatchObject({result:{ok:true},text:source});
});
