// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
// Content identity, position moves and byte-preserving own-hook approvals only.
import { createHash } from "node:crypto";
import { isMoshiHookCommand } from "./hook-script";

type ObjectValue = Record<string, unknown>;
export interface CodexHookEntry {
  key: string;
  command: string;
  hash: string;
  own: boolean;
  computedHash?: string;
}

/** Isolated stdio discovery only: initialize + hooks/list, never thread/start or turn/start. */
export const CODEX_HASH_LOOKUP_SCRIPT = String.raw`
import sys,json,tempfile,os,subprocess,select,time,shutil
entries=json.load(sys.stdin)
root=tempfile.mkdtemp(prefix='moshi-codex-hashes-')
child=None
try:
 hooks={}
 for e in entries:
  if not e['own']: continue
  event=e['event']; hooks.setdefault(event,[]).append({'hooks':[e['hook']],**({'matcher':e['matcher']} if 'matcher' in e else {})})
 with open(os.path.join(root,'hooks.json'),'w') as f: json.dump({'hooks':hooks},f)
 with open(os.path.join(root,'config.toml'),'w') as f: f.write('')
 env=dict(os.environ); env['CODEX_HOME']=root
 child=subprocess.Popen(['codex','-c','approval_policy="never"','-c','features.plugins=false','app-server'],cwd=root,env=env,stdin=subprocess.PIPE,stdout=subprocess.PIPE,stderr=subprocess.DEVNULL)
 def send(obj): child.stdin.write((json.dumps(obj)+'\n').encode()); child.stdin.flush()
 def response(wanted):
  deadline=time.monotonic()+3; pending=b''
  while time.monotonic()<deadline:
   if not select.select([child.stdout],[],[],max(0,deadline-time.monotonic()))[0]: break
   chunk=os.read(child.stdout.fileno(),65536)
   if not chunk: break
   pending+=chunk
   if len(pending)>2*1024*1024: break
   while b'\n' in pending:
    line,pending=pending.split(b'\n',1)
    try: obj=json.loads(line)
    except Exception: continue
    if obj.get('id')==wanted:
     if 'error' in obj: raise ValueError()
     return obj.get('result',{})
  raise TimeoutError()
 send({'id':1,'method':'initialize','params':{'clientInfo':{'name':'moshi_hook_trust','version':'1'},'capabilities':{'experimentalApi':True}}})
 response(1); send({'method':'initialized'})
 send({'id':2,'method':'hooks/list','params':{'cwds':[root]}})
 result=response(2); found=[]
 for row in result.get('data',[]):
  for hook in row.get('hooks',[]):
   if isinstance(hook.get('currentHash'),str) and isinstance(hook.get('command'),str):
    found.append({k:hook[k] for k in ('key','command','currentHash')})
 print(json.dumps(found))
except Exception: print('[]')
finally:
 if child is not None:
  child.kill(); child.wait()
 shutil.rmtree(root,ignore_errors=True)
`;

export function codexLookupEntries(source: string | undefined, home: string): unknown[] {
  const hooks = JSON.parse(source ?? "{}").hooks ?? {};
  return Object.entries(hooks).flatMap(([event, groups]) => Array.isArray(groups) ? groups.flatMap((group) =>
    Array.isArray(group?.hooks) ? group.hooks.filter((hook: ObjectValue) => isMoshiHookCommand(hook?.command, "codex", event, home)).map((hook: ObjectValue) => ({ event, hook, own: true, ...(typeof group.matcher === "string" ? { matcher: group.matcher } : {}) })) : []) : []);
}

export const codexEventLabel = (event: string): string => event.replace(/([a-z])([A-Z])/gu, "$1_$2").toLowerCase();

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([key, child]) => [key, canonical(child)]));
  return value;
}

/** Codex hashes the normalized handler, not its source path or array position. */
export function codexTrustedHash(event: string, group: ObjectValue, hook: ObjectValue): string {
  const label = codexEventLabel(event);
  const capped = label === "interrupt" || label === "session_end";
  // JSON uses `timeout`, NOT timeoutSec (the latter in older Moshi files is ignored by Codex).
  let timeout = Math.max(1, typeof hook.timeout === "number" ? hook.timeout : capped ? 1 : 600);
  if (capped) timeout = Math.min(3, timeout);
  const handler = { type: "command", command: hook.command, timeout, async: hook.async ?? false,
    ...(typeof hook.statusMessage === "string" ? { statusMessage: hook.statusMessage } : {}) };
  const identity = { event_name: label, hooks: [handler],
    ...(!["stop", "interrupt", "user_prompt_submit"].includes(label) && typeof group.matcher === "string" ? { matcher: group.matcher } : {}) };
  return `sha256:${createHash("sha256").update(JSON.stringify(canonical(identity))).digest("hex")}`;
}

export function codexHookEntries(source: string | undefined, path: string, home = path.replace(/\/\.codex\/hooks\.json$/u, "")): CodexHookEntry[] {
  if (!source) return [];
  const root = JSON.parse(source) as { hooks?: Record<string, { hooks?: ObjectValue[] }[]> };
  return Object.entries(root.hooks ?? {}).flatMap(([event, groups]) => Array.isArray(groups) ? groups.flatMap((group, gi) =>
    Array.isArray(group?.hooks) ? group.hooks.flatMap((hook, hi) => hook?.type === "command" && typeof hook.command === "string" ? [{
      key: `${path}:${codexEventLabel(event)}:${gi}:${hi}`, command: hook.command, hash: codexTrustedHash(event, group, hook), own: isMoshiHookCommand(hook.command, "codex", event, home),
    }] : []) : []) : []);
}

/**
 * Runs on the target host through the existing installer runner. tomllib validates the ENTIRE
 * file before any write; no config values or parser diagnostics are ever printed. A host without
 * Python 3.11+ fails closed. Atomic replacement follows symlinks to preserve dotfile links.
 */
export const TRUST_EDIT_SCRIPT = String.raw`
import sys, json, os, stat, tempfile, shutil, hashlib
try:
 import tomllib
except ImportError:
 print(json.dumps({'ok':False,'reason':'parser-unavailable'})); sys.exit(0)

def fail(reason):
 print(json.dumps({'ok':False,'reason':reason})); sys.exit(0)

request=json.load(sys.stdin)
path=os.path.join(sys.argv[1], '.codex/config.toml')
target=os.path.realpath(path)
def identity(info):
 return (info.st_dev,info.st_ino,info.st_size,info.st_mtime_ns,info.st_ctime_ns,info.st_mode)

def snapshot():
 try:
  with open(path,'rb') as f:
   info=identity(os.fstat(f.fileno())); raw=f.read()
   if identity(os.fstat(f.fileno()))!=info: fail('config-changed')
  # A save can replace the inode or mutate it after read() but before close().
  if os.path.realpath(path)!=target or identity(os.stat(path))!=info: fail('config-changed')
  return raw,(info,identity(os.lstat(path)),hashlib.sha256(raw).digest())
 except FileNotFoundError:
  if os.path.lexists(path): fail('config-changed')
  return b'',None

try:
 raw,observed=snapshot()
 content=raw.decode('utf-8')
except UnicodeDecodeError:
 fail('invalid-config')
except OSError:
 fail('unreadable-config')
if 'expected' in request and content != request['expected']: fail('config-changed')
try:
 parsed=tomllib.loads(content)
 hooks=parsed.get('hooks',{}); features=parsed.get('features',{})
 if not isinstance(hooks,dict) or not isinstance(features,dict): fail('invalid-config')
 states=hooks.get('state',{})
 if not isinstance(states,dict) or any(not isinstance(v,dict) for v in states.values()): fail('invalid-config')
except Exception:
 fail('invalid-config')
# A valid prefix proves this header is outside multiline strings and arrays. Use the full
# parser rather than guessing quote state; four/five-quote string endings are legal TOML.
headers=[]; offset=0; explicit_state=False
for line in content.splitlines(True):
 if line.lstrip().startswith('['):
  try:
   table=tomllib.loads(line)
   tomllib.loads(content[:offset])
   state=table.get('hooks',{}).get('state',{})
   if 'state' in table.get('hooks',{}): explicit_state=True
   key=next(iter(state)) if isinstance(state,dict) and len(state)==1 else None
   headers.append((offset,key,len(line)))
  except Exception: pass
 offset+=len(line)

blocks={}
for n,(start,key,headerlen) in enumerate(headers):
 if key is not None:
  end=headers[n+1][0] if n+1<len(headers) else len(content)
  blocks[key]=(start,end,content[start:end],headerlen)

# tomllib sees inline/dotted state tables too; the byte editor must account for EVERY
# approval before hooks may move. Unsupported layouts refuse install as well as cleanup.
if set(states)-set(blocks) or ('state' in hooks and not explicit_state): fail('invalid-edit')
if request.get('inspect'):
 print(json.dumps({'ok':True,'enabled':hooks.get('enabled',True) is not False and features.get('hooks',True) is not False,'states':{k:{f:v for f,v in s.items() if f in ('trusted_hash','enabled')} for k,s in states.items()}})); sys.exit(0)

before=request.get('before',[]); after=request.get('after',[])
ownhash={h for e in before+after if e['own'] for h in (e['hash'],e.get('computedHash',e['hash']))}
paths={e['key'].rsplit(':',3)[0] for e in before+after} | set(request.get('sourcePaths',[]))
def owned(k):
 return k.rsplit(':',3)[0] in paths and states.get(k,{}).get('trusted_hash') in ownhash
ownslots={e['key'] for e in before if e['own']}
ownedkeys={k for k in blocks if owned(k) or (k in ownslots and '# moshi-managed-hook-trust' in blocks[k][2])}
disabled={e['key'].rsplit(':',3)[1] for e in before+after if e['own'] and any(states[k].get('enabled') is False and states[k].get('trusted_hash') in (e['hash'],e.get('computedHash',e['hash'])) for k in ownedkeys)}

# Match unchanged user handlers by content and occurrence, then move their EXISTING approvals,
# including enabled=false. Never compute or grant a user approval. Snapshot all moves first.
destinations={}; available={}
for entry in after:
 if not entry['own']: available.setdefault((entry['command'],entry['hash']),[]).append(entry['key'])
for entry in before:
 if entry['own']: continue
 choices=available.get((entry['command'],entry['hash']),[])
 if choices:
  new=choices.pop(0)
  if new!=entry['key'] and entry['key'] in blocks and entry['key'] not in ownedkeys: destinations[entry['key']]=new

edits={}; additions=[]
for old,new in destinations.items():
 start,end,text,hlen=blocks[old]
 # Only the header changes; keep every byte in the user's approval body.
 newline='\r\n' if text[:hlen].endswith('\r\n') else '\n'
 # Preserve the old header's trailing comment, including its spacing.
 header=text[:hlen]; q=None; escaped=False; close=0
 for pos,ch in enumerate(header):
  if q:
   if escaped: escaped=False; continue
   if ch=='\\' and q=='"': escaped=True; continue
   if ch==q: q=None
  elif ch in ('"',"'"): q=ch
  elif ch==']': close=pos; break
 additions.append('[hooks.state.'+json.dumps(new,ensure_ascii=False)+']'+header[close+1:]+text[hlen:])
 edits[old]=''
for key in ownedkeys: edits[key]=''
for entry in after:
 if not entry['own']: continue
 key=entry['key']; old=states.get(key,{})
 if key in blocks and key not in destinations and key not in ownedkeys:
  # This slot is now Moshi's. Its former occupant must either be moved above or be absent.
  fail('approval-conflict')
 disabled_here=entry['key'].rsplit(':',3)[1] in disabled or (old.get('enabled') is False and key not in destinations)
 # Keep an unchanged own approval byte-for-byte (including the user's comments).
 if key in ownedkeys and old.get('trusted_hash')==entry['hash'] and (old.get('enabled') is False)==disabled_here:
  edits.pop(key,None); continue
 additions.append('[hooks.state.'+json.dumps(key,ensure_ascii=False)+']\n# moshi-managed-hook-trust\ntrusted_hash = '+json.dumps(entry['hash'])+'\n'+('enabled = false\n' if disabled_here else ''))

pieces=[]; cursor=0
for key in sorted(edits,key=lambda k: blocks[k][0]):
 start,end,_,_=blocks[key]
 pieces.extend((content[cursor:start],edits[key])); cursor=end
pieces.append(content[cursor:])
result=''.join(pieces)
for addition in additions:
 if result and not result.endswith('\n'): result+='\n'
 result+=addition
try: tomllib.loads(result)
except Exception: fail('invalid-edit')
if result==content:
 print(json.dumps({'ok':True,'updated':False})); sys.exit(0)
try:
 os.makedirs(os.path.dirname(target),exist_ok=True)
 mode=stat.S_IMODE(os.stat(target).st_mode) if os.path.exists(target) else 0o600
 if os.path.exists(target) and not os.path.lexists(path+'.moshi-backup'): shutil.copy2(target,path+'.moshi-backup')
 fd,tmp=tempfile.mkstemp(prefix='.moshi-trust-',dir=os.path.dirname(target))
 try:
  os.fchmod(fd,mode)
  with os.fdopen(fd,'w',encoding='utf-8',newline='') as f: f.write(result); f.flush(); os.fsync(f.fileno())
  # Finish the full byte/hash comparison before the final metadata-only guard.
  current,latest=snapshot()
  if latest!=observed or current!=raw: fail('config-changed')
  if observed is None:
   # Atomic create-if-absent: a first Codex save after the check must win too.
   try: os.link(tmp,target)
   except FileExistsError: fail('config-changed')
  else:
   final_target=os.path.realpath(path)
   # Config reads, parsing, edits, full byte/hash comparison and temp-file write/fsync
   # are complete. Only identity checks precede replace. A Codex save between the
   # final stat and os.replace can still be overwritten; closing that remaining
   # window requires a lock honoured by Codex as well as this writer.
   try:
    final_link=os.lstat(path)
    if final_target!=target or identity(final_link)!=observed[1]: fail('config-changed')
    if stat.S_ISLNK(final_link.st_mode) and identity(os.stat(final_target))!=observed[0]: fail('config-changed')
   except FileNotFoundError: fail('config-changed')
   os.replace(tmp,target)
 finally:
  if os.path.exists(tmp): os.unlink(tmp)
except OSError: fail('write-failed')
print(json.dumps({'ok':True,'updated':True}))
`;
