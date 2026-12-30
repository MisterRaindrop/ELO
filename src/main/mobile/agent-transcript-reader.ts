import { sessionCapabilities } from "../../shared/cloud-sessions";
import type { SessionRecord } from "../../shared/contracts";
import { PYTHON_MOSHI_HOME } from "../../shared/moshi-paths";

const CLOUD_TRANSCRIPT_REASON = "云端会话无本地记录 / Cloud sessions do not have local transcript files";

/** Check the session on the main process before invoking the host script, which only sees pane IDs. */
export function localTranscriptUnavailable(session: Pick<SessionRecord, "cloud">): { available: false; reason: string } | undefined {
  if (!sessionCapabilities(session).canUseLocalTranscript) {
    return { available: false, reason: CLOUD_TRANSCRIPT_REASON };
  }
}

/**
 * For an Agent started before Moshi Hooks were installed: finds Claude Code, Codex or Antigravity among the
 * pane's processes and its record: the rollout file Codex holds open, the id it was resumed with
 * (`--resume <id>`, `resume <id>`), or the one record for its working directory begun since it
 * started. More than one candidate is reported as such, never guessed. Read-only: ps, /proc or lsof.
 * A `hint` (what an earlier read found) is reused while the same Agent process runs.
 * A pane that entered a container (`lxc exec box -- bash`, `docker exec -it box sh`…) has its Agent
 * outside the pane's process tree: it is found on the host by the container's cgroup and its files
 * are read through /proc/<pid>/root, with nothing run or installed inside the container.
 */
const agentProcessFallback = String.raw`
UUID=r"[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}"
SLACK=2
# Tests stand a directory in for /proc; on a host it is always /proc.
PROC=os.environ.get("MOSHI_PROC_ROOT") or "/proc"
# The container the Agent runs in, when it does: {"name","tool","top"}; its paths start with top.
CONTAINER=None
def old_hooks():
    # Hooks from before the record file (<key>.transcript.json) still write the pane's events: they
    # need updating rather than installing.
    state=${PYTHON_MOSHI_HOME}+"/state/"+key+"."
    return any(os.path.exists(state+e+".json") for e in ("start","stop","permission"))
def no_hooks():
    return "Moshi Hooks 需要更新" if old_hooks() else "没装 Moshi Hooks"
def unsure():
    return "Moshi Hooks 需要更新，更新前分不清" if old_hooks() else "没装 Moshi Hooks 时分不清"
def run(argv,raw=False):
    # Decoded as UTF-8 explicitly: under a C locale Python 3.6 would reject any non-ASCII byte.
    try: out=subprocess.run(argv,stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,timeout=5).stdout
    except Exception: out=b""
    return out if raw else out.decode("utf-8","replace")
def lsof_names(argv):
    # lsof prints bytes it deems unprintable (all non-ASCII under a C locale) as \xNN.
    return [re.sub(rb"\\x([0-9a-fA-F]{2})",lambda m: bytes([int(m.group(1),16)]),line[1:])
        for line in run(argv,True).splitlines() if line.startswith(b"n")]
def seconds(etime):
    # ps etime is [[dd-]hh:]mm:ss
    days,_,rest=etime.rpartition("-"); total=0
    for part in rest.split(":"): total=total*60+(int(part) if part.isdigit() else 0)
    return total+(int(days)*86400 if days.isdigit() else 0)
def agent_kind(args):
    for word in args.split()[:2]:
        name=os.path.basename(word)
        if name=="claude" or "claude-code/cli" in word or re.search(r"(?:^|/)claude/versions/\d+\.\d+\.\d+(?:[-+][\w.-]+)?$",word): return "claude"
        if name in ("codex","codex.js") or "@openai/codex" in word: return "codex"
        if name in ("agy","antigravity","antigravity-cli") or re.search(r"(?:^|/)antigravity-cli/(?:bin|dist)/(?:agy|index|cli)(?:\.js)?$",word): return "antigravity"
    return None
def hook_agent(agent):
    return "antigravity" if agent=="agy" else agent
def local_agent_words(kind,args):
    # A remote CLI may share both cwd and start time with a local conversation.
    # Check before trusting even a cached process hint or a pane's previous hook.
    words=args.split()
    flag={"codex":"--cloud","antigravity":"--remote-agent"}.get(kind)
    if flag:
        for word in words[1:]:
            if word=="--": break
            if word.split("=",1)[0]==flag: fail(${JSON.stringify(CLOUD_TRANSCRIPT_REASON)})
    return words
def session_arg(kind,words):
    if kind=="antigravity":
        flags=("--conversation","-r","--resume")
    else:
        flags=("--resume","-r","--session-id") if kind=="claude" else ("resume","--resume")
    for i,word in enumerate(words):
        for flag in flags:
            if flag.startswith("-") and word.startswith(flag+"="): value=word[len(flag)+1:]
            elif word==flag and i+1<len(words): value=words[i+1]
            else: continue
            if re.fullmatch(UUID,value): return value
    return None
def continues(kind,words):
    # Picks up an earlier conversation, whose record began before this process did.
    flags=("-c","--continue","-r","--resume","--conversation") if kind=="antigravity" else (
        ("-c","--continue","-r","--resume") if kind=="claude" else ("resume","--last"))
    return any(word.split("=")[0] in flags for word in words[1:])
def process_cwd(p):
    # Text as the Agent sees it (UTF-8), for Claude's directory name and Codex's recorded cwd.
    try: return os.readlink(os.fsencode(PROC)+b"/%d/cwd"%p).decode("utf-8","replace")
    except OSError: pass
    names=lsof_names(["lsof","-a","-p",str(p),"-d","cwd","-Fn"])
    return names[0].decode("utf-8","replace") if names else ""
def process_env(p,name,default):
    try:
        with open(PROC+"/%d/environ"%p,"rb") as f: data=f.read(262144)
    except OSError: return default
    for item in data.split(b"\0"):
        if item.startswith(name.encode()+b"="): return os.fsdecode(item.split(b"=",1)[1]) or default
    return default
def config_root(p,kind):
    if kind=="antigravity":
        def setting(name,default):
            fallback=default if CONTAINER else os.environ.get(name) or default
            return process_env(p,name,fallback) if p is not None else fallback
        home=setting("HOME","/root" if CONTAINER else os.path.expanduser("~"))
        gemini=setting("GEMINI_CLI_HOME",os.path.join(home,".gemini"))
        base=setting("ANTIGRAVITY_HOME",os.path.join(gemini,"antigravity-cli"))
        return host_path(os.path.join(base,"brain"))
    if CONTAINER:
        # The Agent's own HOME and settings, resolved inside the container.
        home=process_env(p,"HOME","/root")
        base=process_env(p,"CLAUDE_CONFIG_DIR",home+"/.claude")+"/projects" if kind=="claude" else process_env(p,"CODEX_HOME",home+"/.codex")+"/sessions"
        return CONTAINER["top"]+(inside(base) or "/nonexistent")
    if kind=="claude": return os.path.realpath(os.path.join(process_env(p,"CLAUDE_CONFIG_DIR",os.path.expanduser("~/.claude")),"projects"))
    return os.path.realpath(os.path.join(process_env(p,"CODEX_HOME",os.path.expanduser("~/.codex")),"sessions"))
def antigravity_log(root,sid):
    logs=os.path.join(root,sid,".system_generated","logs")
    for name in ("transcript_full.jsonl","transcript.jsonl"):
        path=host_path(os.path.join(logs,name))
        if path.startswith(root+os.sep) and path.endswith(".jsonl") and os.path.isfile(path): return path
    return None
def claude_project(cwd):
    # Claude Code replaces each UTF-16 unit that is not an ASCII letter or digit (two for an emoji),
    # and past 200 characters keeps the first 200 plus "-" and a hash: matched here by a glob.
    name="".join(c if ("a"<=c<="z" or "A"<=c<="Z" or "0"<=c<="9") else ("--" if ord(c)>0xFFFF else "-") for c in cwd)
    return name if len(name)<=200 else name[:200]+"-*"
def stamp(value):
    m=re.match(r"(\d{4})-(\d\d)-(\d\d)T(\d\d):(\d\d):(\d\d)(?:\.\d+)?(Z|[+-]\d\d:?\d\d)?$",value) if isinstance(value,str) else None
    if not m: return None
    at=calendar.timegm(tuple(int(x) for x in m.groups()[:6])); zone=m.group(7)
    if zone and zone!="Z":
        digits=zone[1:].replace(":",""); at-=(1 if zone[0]=="+" else -1)*(int(digits[:2])*3600+int(digits[2:])*60)
    return at
def first_record(path):
    """When the record began (its first timestamp) and Codex's session_meta, from its first lines."""
    meta=None
    try:
        with open(path,"rb") as f:
            for _ in range(20):
                line=f.readline(1048576)
                if not line: break
                try: value=json.loads(line.decode("utf-8","replace"))
                except ValueError: continue
                if not isinstance(value,dict): continue
                payload=value.get("payload") if isinstance(value.get("payload"),dict) else {}
                if value.get("type")=="session_meta": meta=payload
                when=stamp(value.get("timestamp")) or stamp(payload.get("timestamp")) or stamp(value.get("created_at"))
                if when is not None: return when,meta
    except OSError: pass
    return None,meta
def modified_since(path,started):
    try: return os.stat(path).st_mtime>=started-SLACK
    except OSError: return False
def pick(candidates,started,continued,what):
    """
    The one record begun since the process started. A continued conversation's record began earlier
    (a new one only when there was nothing to continue); otherwise an earlier-begun record written
    since is another process's, such as a "claude -p" that finished meanwhile, and never taken.
    """
    fresh=[p for p,when in candidates if when is not None and when>=started-SLACK]
    older=[p for p,when in candidates if when is not None and when<started-SLACK]
    unknown=[p for p,when in candidates if when is None]
    for group in ((older+unknown,fresh) if continued else (fresh+unknown,)):
        if len(group)>1: fail("这个 "+what+" 启动后，同一目录下写了多份会话记录，"+unsure()+"是哪一份")
        if group: return group[0]
    return None
def open_rollouts(pids,root):
    """Codex keeps its rollout file open: the exact record, read from the process itself."""
    names=[]
    if not CONTAINER and not os.path.isdir(PROC+"/self/fd"):
        names=[os.fsdecode(name) for name in lsof_names(["lsof","-p",",".join(str(q) for q in pids),"-Fn"])]
    for q in pids if not names else []:
        try: fds=os.listdir(PROC+"/%d/fd"%q)
        except OSError: continue
        for fd in fds:
            try: names.append(os.readlink(PROC+"/%d/fd/%s"%(q,fd)))
            except OSError: pass
    found=set()
    for name in names:
        base=os.path.basename(name)
        if base.startswith("rollout-") and base.endswith(".jsonl"):
            real=host_path(name)
            if real.startswith(root+os.sep) and os.path.isfile(real): found.add(real)
    return sorted(found)
def inside(path):
    """A path in the container with its symlinks followed there, never on the host; None past 40 links."""
    top=CONTAINER["top"]; parts=[x for x in path.split("/") if x and x!="."]; done=[]; hops=0
    while parts:
        part=parts.pop(0)
        if part=="..":
            if done: done.pop()
            continue
        try: target=os.readlink(top+"/"+"/".join(done+[part]))
        except OSError: done.append(part); continue
        hops+=1
        if hops>40: return None
        if target.startswith("/"): done=[]
        parts=[x for x in target.split("/") if x and x!="."]+parts
    return "/"+"/".join(done)
def host_path(path):
    """Where the host reads a path the Agent sees: resolved, and in a container through /proc/<pid>/root."""
    if not CONTAINER: return os.path.realpath(path)
    top=CONTAINER["top"]
    if path.startswith(top+"/"): path=path[len(top):]
    inner=inside(path)
    return top+inner if inner else ""
def exec_target(args):
    """(tool, container) for a process that enters a container: lxc/incus/docker/podman exec."""
    words=args.split()
    for i,word in enumerate(words[:3]):
        tool=os.path.basename(word)
        if tool not in ("lxc","incus","docker","podman") or i+1>=len(words) or words[i+1]!="exec": continue
        valued=("--cwd","--env","--group","--user","--mode","--project") if tool in ("lxc","incus") else ("-e","--env","--env-file","-u","--user","-w","--workdir","--detach-keys")
        rest=words[i+2:]; j=0
        while j<len(rest):
            w=rest[j]
            if w=="--": return None
            if w.startswith("-"):
                j+=2 if w in valued else 1
                continue
            # lxc names a container on another server as remote:name; local: is this one.
            name=w.split(":")[-1] if tool in ("lxc","incus") else w
            return (tool,name) if re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.-]{0,127}",name) else None
        return None
    return None
def container_id(tool,name):
    if tool in ("lxc","incus"): return None
    if re.fullmatch(r"[0-9a-f]{12,64}",name): return name
    # A docker/podman name to its id: a read-only inspect.
    cid=run([tool,"inspect","-f","{{.Id}}",name]).strip()
    return cid if re.fullmatch(r"[0-9a-f]{64}",cid) else None
def member(q,tool,name,cid):
    """Whether host process q runs in the container, by its cgroup."""
    try:
        with open(PROC+"/%d/cgroup"%q,"rb") as f: text=f.read(65536).decode("utf-8","replace")
    except OSError: return False
    if tool in ("lxc","incus"):
        return re.search(r"(^|/)(lxc\.payload\.|lxc/)"+re.escape(name)+r"(/|$)",text,re.M) is not None
    return bool(cid) and any(found.startswith(cid) for found in re.findall(r"[0-9a-f]{64}",text))
def from_hint(hint):
    """An earlier read's answer, while the same Agent process (same pid and start) still runs."""
    try: h=json.loads(hint)
    except ValueError: return None
    if not isinstance(h,dict): return None
    p=h.get("pid"); kind=h.get("agent"); sid=h.get("sid"); path=h.get("path"); was=h.get("started")
    if not (isinstance(p,int) and kind in ("claude","codex","antigravity") and isinstance(sid,str) and re.fullmatch(SID,sid)
            and isinstance(path,str) and isinstance(was,int)): return None
    parts=run(["ps","-o","etime=,args=","-ww","-p",str(p)]).strip().split(None,1)
    if len(parts)<2 or agent_kind(parts[1])!=kind or abs(time.time()-seconds(parts[0])-was)>SLACK+1: return None
    local_agent_words(kind,parts[1])
    if not os.path.isfile(path): return None
    box=h.get("container")
    if box is not None:
        tool=h.get("tool")
        if not (isinstance(box,str) and tool in ("lxc","incus","docker","podman") and member(p,tool,box,container_id(tool,box))): return None
        global CONTAINER
        CONTAINER={"name":box,"tool":tool,"top":PROC+"/%d/root"%p}
    if kind=="claude":
        try:
            path_mtime=os.stat(path).st_mtime
            if any(f!=path and os.stat(f).st_mtime>path_mtime+SLACK for f in glob.glob(os.path.join(os.path.dirname(path),"*.jsonl"))):
                return None
        except OSError: pass
    return kind,sid,config_root(p,kind),path,h
PROCS_CACHE=None
def read_procs():
    global PROCS_CACHE
    if PROCS_CACHE is not None: return PROCS_CACHE
    procs={}; children={}; parent={}
    for line in run(["ps","-A","-ww","-o","pid=,ppid=,etime=,args="]).splitlines():
        parts=line.split(None,3)
        if len(parts)<4 or not parts[0].isdigit() or not parts[1].isdigit(): continue
        procs[int(parts[0])]=(parts[2],parts[3]); children.setdefault(int(parts[1]),[]).append(int(parts[0])); parent[int(parts[0])]=int(parts[1])
    PROCS_CACHE=(procs,children,parent,time.time())
    return PROCS_CACHE
def proc_tree(children,top):
    order=[]; queue=[top]
    while queue and len(order)<500:
        q=queue.pop(0)
        if q in order: continue
        order.append(q); queue.extend(children.get(q,[]))
    return order
def hook_session_id(payload):
    for key in ("session_id","sessionId","thread_id","conversationId","conversation_id"):
        sid=payload.get(key)
        if isinstance(sid,str) and re.fullmatch(SID,sid): return sid
    return None
def meta_is_stale(pane_pid,meta,meta_mtime):
    """Reject a pane's transcript.json when a live Agent in the pane proves it came from an earlier process."""
    procs,children,_,now=read_procs()
    if pane_pid not in procs: return False
    order=proc_tree(children,pane_pid)
    agents=[(q,agent_kind(procs[q][1])) for q in order if q in procs and agent_kind(procs[q][1])]
    if not agents:
        return any(q in procs and exec_target(procs[q][1]) for q in order)
    p,kind=agents[0]; words=local_agent_words(kind,procs[p][1]); started=now-seconds(procs[p][0])
    if hook_agent(meta.get("agent"))!=kind: return True
    if meta_mtime is not None and meta_mtime<started-SLACK: return True
    payload=meta.get("payload") if isinstance(meta.get("payload"),dict) else {}
    meta_sid=hook_session_id(payload)
    arg_sid=session_arg(kind,words)
    if arg_sid and arg_sid!=meta_sid and (meta_mtime is None or meta_mtime<started+SLACK): return True
    return False
def by_agent_process(pane_pid,hint,incomplete_hook=False):
    known=from_hint(hint) if hint else None
    if known: return known
    global CONTAINER
    procs,children,parent,now=read_procs()
    def begun(q): return now-seconds(procs[q][0])
    def ancestors(q):
        chain=[]
        while q in parent and parent[q] in procs and len(chain)<100: q=parent[q]; chain.append(q)
        return chain
    def tree(top): return proc_tree(children,top)
    order=tree(pane_pid)
    agents=[(q,agent_kind(procs[q][1])) for q in order if q in procs and agent_kind(procs[q][1])]
    entry=None if agents else next(((q,exec_target(procs[q][1])) for q in order if q in procs and exec_target(procs[q][1])),None)
    in_box=lambda q: True
    if entry:
        client,(tool,box)=entry; cid=container_id(tool,box)
        in_box=lambda q: member(q,tool,box,cid)
        # Its Agents, the outermost of each process chain (an Agent's helpers can look like one too).
        found=[q for q in procs if agent_kind(procs[q][1]) and in_box(q)]
        found=[q for q in found if not any(a in found for a in ancestors(q))]
        if not found: fail("这个会话进入了容器 "+box+"，容器里没找到 Claude Code、Codex 或 Antigravity")
        # The shell this pane's exec started in the container began with the exec client.
        t0=begun(client); near=lambda q: abs(begun(q)-t0)<=3
        mine=[q for q in found if any(near(a) and in_box(a) for a in [q]+ancestors(q))]
        if not mine:
            if any(near(q) and in_box(q) for q in procs if q not in order):
                fail("这个会话进入了容器 "+box+"，但它的 shell 下没有在运行的 Claude Code、Codex 或 Antigravity")
            # Not told apart by time: only a lone Agent with a lone way in is this pane's.
            ways=[q for q in procs if exec_target(procs[q][1])==(tool,box)]
            mine=found if len(found)==1 and len(ways)==1 else []
        if len(mine)!=1: fail("容器 "+box+" 里有多个 Agent，分不清是哪一个")
        top=PROC+"/%d/root"%mine[0]
        try: os.listdir(top)
        except OSError: fail("读不到容器 "+box+" 里的文件（需要以 root 登录这台主机）")
        CONTAINER={"name":box,"tool":tool,"top":top}
        agents=[(mine[0],agent_kind(procs[mine[0]][1]))]
    if not agents: fail("Agent 尚未提供可识别的会话记录" if incomplete_hook else "此会话没有 Moshi Hooks 记录，进程里也没找到 Claude Code、Codex 或 Antigravity")
    p,kind=agents[0]; words=local_agent_words(kind,procs[p][1])
    started=int(time.time()-seconds(procs[p][0])); sid=session_arg(kind,words); path=None
    root=config_root(p,kind); continued=continues(kind,words)
    if kind=="claude":
        if sid:
            matches=glob.glob(os.path.join(root,"*",sid+".jsonl"))
            if len(matches)>1: fail("Claude Code 会话 "+sid+" 有多份记录，"+unsure()+"是哪一份")
            if not matches: fail("没找到 Claude Code 会话 "+sid+" 的记录")
            path=matches[0]
        else:
            cwd=process_cwd(p)
            if not cwd: fail(no_hooks()+"，也读不到 Claude Code 的工作目录")
            # Another Claude Code in the same directory (outside this pane) writes next to it.
            if any(q not in order and q!=p and q not in ancestors(p) and agent_kind(a)=="claude" and in_box(q) and process_cwd(q)==cwd for q,(e,a) in procs.items()):
                fail("同一目录下有多个 Claude Code 会话，"+unsure()+"是哪一个")
            recent=[f for f in glob.glob(os.path.join(root,claude_project(cwd),"*.jsonl")) if modified_since(f,started)]
            path=pick([(f,first_record(f)[0]) for f in recent],started,continued,"Claude Code")
            if not path: fail("没找到这个 Claude Code 启动后写的记录")
            sid=os.path.basename(path)[:-len(".jsonl")]
    elif kind=="antigravity":
        if not root: fail("读不到 Antigravity 的会话目录")
        if sid:
            path=antigravity_log(root,sid)
        else:
            recent=[]
            for directory in glob.iglob(os.path.join(glob.escape(root),"*")):
                conversation=os.path.basename(directory)
                if not re.fullmatch(UUID,conversation): continue
                log=antigravity_log(root,conversation)
                if log and modified_since(log,started): recent.append((log,first_record(log)[0],conversation))
            path=pick([(f,when) for f,when,_ in recent],started,continued,"Antigravity")
            if path: sid=next(i for f,_,i in recent if f==path)
        if not path: fail("没找到这个 Antigravity 的会话记录")
    else:
        held=open_rollouts(tree(p),root)
        if len(held)>1: fail("这个 Codex 打开了多份会话记录，"+unsure()+"是哪一份")
        if held:
            path=held[0]; meta=first_record(path)[1] or {}; ids=re.findall(UUID,os.path.basename(path))
            sid=meta.get("id") if isinstance(meta.get("id"),str) else (ids[-1] if ids else None)
        elif not sid:
            cwd=process_cwd(p); found=[]; count=0
            # Rollouts sit under YYYY/MM/DD: days before the process started (with a day's margin) are skipped.
            day=time.localtime(started-86400); floor=(day.tm_year,day.tm_mon,day.tm_mday)
            for directory,dirs,files in os.walk(root,followlinks=False):
                rel=[] if directory==root else os.path.relpath(directory,root).split(os.sep)
                def old(d):
                    parts=rel+[d]
                    return len(parts)<=3 and all(x.isdigit() for x in parts) and tuple(int(x) for x in parts)<floor[:len(parts)]
                dirs[:]=[d for d in dirs if not os.path.islink(os.path.join(directory,d)) and not old(d)]
                count+=len(files)
                if count>50000: fail("Codex 记录较多，请在 Agent 中发送一条消息让 Moshi Hooks 识别会话")
                for name in files:
                    full=os.path.join(directory,name)
                    if not (name.startswith("rollout-") and name.endswith(".jsonl")) or not modified_since(full,started): continue
                    when,meta=first_record(full)
                    if isinstance(meta,dict) and meta.get("cwd")==cwd and isinstance(meta.get("id"),str): found.append((full,when,meta["id"]))
            path=pick([(f,when) for f,when,_ in found],started,continued,"Codex")
            if not path: fail("没找到这个 Codex 启动后写的记录")
            sid=[i for f,_,i in found if f==path][0]
    if not isinstance(sid,str) or not re.fullmatch(SID,sid): fail("Agent 的会话标识无效")
    found={"pid":p,"agent":kind,"sid":sid,"started":started}
    if CONTAINER: found.update(container=CONTAINER["name"],tool=CONTAINER["tool"])
    return kind,sid,root,path,found
`;

/** Runs on the selected host, through the existing authenticated runner.
 * Inputs are argv; neither a filename nor executable comes from the phone.
 * Python is required only for Chat View, never for the terminal itself.
 */
export const readAgentTranscript = String.raw`
import os,sys,json,re,hashlib,stat,glob,subprocess,time,calendar
try:
    import sqlite3
    from urllib.parse import quote as url_quote
except Exception:
    sqlite3=None; url_quote=None
# key: the base name of the terminal's hook state files (tmux pane %7: pane-7), chosen by its session backend.
key,pid,cursor=sys.argv[1:4]
hint=sys.argv[4] if len(sys.argv)>4 else ""
def out(value):
    # UTF-8 whatever the locale; a path's undecodable bytes go back out as they were.
    text=json.dumps(value,ensure_ascii=False)
    try: data=text.encode("utf-8","surrogateescape")
    except UnicodeEncodeError: data=text.encode("utf-8","replace")
    sys.stdout.buffer.write(data+b"\n"); sys.stdout.flush()
def fail(message):
    out({"available":False,"reason":message});sys.exit(0)
if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_-]{0,79}",key): fail("会话窗格无效")
if not re.fullmatch(r"[0-9]{1,10}",pid): fail("会话进程无效")
SID=r"[a-zA-Z0-9_-]{8,160}"
${agentProcessFallback}
base=${PYTHON_MOSHI_HOME}+"/state/"+key+".transcript.json"
meta_mtime=None
try:
    with open(base,"rb") as f:
        meta_mtime=os.fstat(f.fileno()).st_mtime
        meta=json.loads(f.read(131072).decode("utf-8","replace"))
except (OSError,ValueError): meta=None
same_pane=isinstance(meta,dict) and str(meta.get("panePid"))==pid
agent=hook_agent(meta.get("agent")) if same_pane else None
payload=meta.get("payload") if same_pane else None
if not isinstance(payload,dict): payload={}
sid=hook_session_id(payload)
incomplete_hook=same_pane and (agent not in ("claude","codex","antigravity") or not sid)
by_process=not same_pane or incomplete_hook or meta_is_stale(int(pid),meta,meta_mtime)
found=None
if by_process:
    # No hook record for this pane's process (an Agent started before Moshi Hooks were installed).
    agent,sid,root,path,found=by_agent_process(int(pid),hint,incomplete_hook)
else:
    path=payload.get("transcript_path") or payload.get("transcriptPath")
    if agent=="antigravity":
        root=config_root(None,agent)
        gemini=os.path.expanduser("~/.gemini")
        if isinstance(path,str):
            for base in (os.environ.get("GEMINI_CLI_HOME") or gemini,gemini):
                legacy=os.path.abspath(os.path.join(base,"antigravity","brain"))
                real_root=os.path.realpath(legacy)
                # Select the legacy root by location before resolving the transcript's symlinks.
                if os.path.abspath(path).startswith((legacy+os.sep,real_root+os.sep)):
                    root=real_root; break
    else:
        root=os.path.realpath(os.path.join(os.environ.get("CLAUDE_CONFIG_DIR") or os.path.expanduser("~/.claude"),"projects") if agent=="claude" else os.path.join(os.environ.get("CODEX_HOME") or os.path.expanduser("~/.codex"),"sessions"))
if not path:
    if agent=="antigravity":
        path=antigravity_log(root,sid)
        if not path: fail("尚未找到此 Agent 的会话记录")
    else:
        candidates=[]; count=0
        for directory,dirs,files in os.walk(root,followlinks=False):
            dirs[:]=[d for d in dirs if not os.path.islink(os.path.join(directory,d))]
            count+=len(files)
            if count>50000: fail("会话记录较多，请更新 Agent Hooks 以提供记录路径")
            candidates.extend(os.path.join(directory,n) for n in files if n==sid+".jsonl" or (agent=="codex" and n.endswith("-"+sid+".jsonl")))
        if len(candidates)!=1: fail("尚未找到此 Agent 的唯一会话记录")
        path=candidates[0]
if not isinstance(path,str): fail("会话记录路径无效")
path=host_path(path)
if not root or not path.startswith(root+os.sep) or not path.endswith(".jsonl"): fail("会话记录不在 Agent 的记录目录内")
extra={"byProcess":by_process}
if CONTAINER: extra["container"]=CONTAINER["name"]
if found is not None: extra["found"]=dict(found,path=path)
def clean_native_title(value):
    if not isinstance(value,str): return None
    cleaned=" ".join(re.sub(r"[\x00-\x1f\x7f-\x9f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]"," ",value).split()).strip()
    return cleaned[:200] if cleaned else None
def safe_regular_file(file_path):
    try:
        st=os.lstat(file_path)
        return st if stat.S_ISREG(st.st_mode) else None
    except OSError:
        return None
def read_antigravity_db_title(ag_home,sid):
    if not sqlite3 or not url_quote or not ag_home: return None
    db_path=os.path.join(ag_home,"conversation_summaries.db")
    if not safe_regular_file(db_path): return None
    for suffix in ("?mode=ro","?mode=ro&immutable=1"):
        con=None
        try:
            con=sqlite3.connect("file:"+url_quote(db_path)+suffix,uri=True,timeout=0.5)
            row=con.execute("SELECT title FROM conversation_summaries WHERE conversation_id = ?",(sid,)).fetchone()
            return clean_native_title(row[0]) if row else None
        except Exception:
            if suffix.endswith("immutable=1"): return None
        finally:
            if con is not None:
                try: con.close()
                except Exception: pass
    return None
def read_codex_index_title(codex_home,sid):
    if not codex_home: return None
    idx_path=os.path.join(codex_home,"session_index.jsonl")
    st=safe_regular_file(idx_path)
    if not st or st.st_size<=0: return None
    needle=sid.encode("utf-8","ignore")
    limit=2*1024*1024
    latest=None
    try:
        with open(idx_path,"rb") as f:
            if st.st_size>limit:
                f.seek(st.st_size-limit)
                f.readline()
            for raw_line in f:
                if needle not in raw_line: continue
                try: obj=json.loads(raw_line.decode("utf-8","replace"))
                except ValueError: continue
                if isinstance(obj,dict) and obj.get("id")==sid:
                    candidate=clean_native_title(obj.get("thread_name") or obj.get("threadName") or obj.get("title"))
                    if candidate: latest=candidate
    except OSError:
        return None
    return latest
def read_native_title(agent,sid,root,head_rows,rows):
    if agent=="antigravity":
        return read_antigravity_db_title(os.path.dirname(root),sid)
    if agent=="claude":
        custom_title=None; ai_title=None
        for item in (head_rows or [])+(rows or []):
            rec=item.get("value") if isinstance(item,dict) else None
            if not isinstance(rec,dict) or rec.get("isSidechain") is True: continue
            kind=rec.get("type")
            if kind=="custom-title":
                named=clean_native_title(rec.get("customTitle"))
                if named: custom_title=named
            elif kind=="ai-title":
                named=clean_native_title(rec.get("aiTitle"))
                if named: ai_title=named
        return custom_title or ai_title
    if agent=="codex":
        indexed=read_codex_index_title(os.path.dirname(root),sid)
        if indexed: return indexed
        for item in (head_rows or [])+(rows or []):
            rec=item.get("value") if isinstance(item,dict) else None
            if not isinstance(rec,dict) or rec.get("type")!="session_meta": continue
            p=rec.get("payload")
            if not isinstance(p,dict): continue
            if isinstance(p.get("id"),str) and p.get("id")!=sid: continue
            named=clean_native_title(p.get("title") or p.get("thread_name") or p.get("threadName"))
            if named: return named
    return None
try:
    with open(path,"rb") as f:
        info=os.fstat(f.fileno())
        if not stat.S_ISREG(info.st_mode): fail("会话记录不是普通文件")
        try: old=json.loads(cursor)
        except ValueError: old={}
        if not isinstance(old,dict): old={}
        # A prefix identifies truncation/replacement even when an inode is reused.
        prefix=f.read(min(128,info.st_size))
        # Keep identity cheap for large logs while detecting in-place edits away
        # from the head. Reuse the offsets carried by an existing cursor so a
        # normal append does not move the sample windows and spuriously reset it.
        supplied=old.get("sampleOffsets")
        if not isinstance(supplied,list) and isinstance(old.get("live"),str):
            try:
                live_cursor=json.loads(old.get("live")); supplied=live_cursor.get("sampleOffsets") if isinstance(live_cursor,dict) else None
            except (ValueError,TypeError): supplied=None
        if isinstance(supplied,list) and all(type(at)==int and 0<=at<info.st_size for at in supplied):
            sample_offsets=sorted(set(supplied))
        else:
            # Absolute windows keep a fresh tail read stable when new bytes
            # are appended. A 64 KiB stride is still only a few KiB of I/O and
            # catches edits in the middle of ordinary multi-megabyte logs.
            sample_offsets=list(range(0, min(info.st_size-127, 8*1024*1024), 65_536)) if info.st_size else []
        def sampled_digest():
            digest=hashlib.sha256()
            for at in sample_offsets:
                f.seek(at); digest.update(str(at).encode()); digest.update(f.read(128))
            return digest.digest()
        samples=sampled_digest()
        identity=hashlib.sha256(os.fsencode(sid+":"+path+":"+str(info.st_dev)+":"+str(info.st_ino))+prefix+samples).hexdigest()
        if old.get("positionOnly") is True:
            # A review paste needs only a boundary. A partial last line belongs before the paste.
            out(dict(available=True,agent=agent,agentSessionID=sid,identity=identity,start=info.st_size,end=info.st_size,size=info.st_size,records=[]))
            sys.exit(0)
        # Mobile requests opt in. Validate both directions on this same open
        # descriptor so a rotation never turns a poll into a read from byte 0.
        mobile=old.get("mobileTail")
        if type(mobile)!=int or not 0<mobile<=524288: mobile=None
        if mobile: extra["mobileTail"]=True
        def boundary(at):
            f.seek(max(0,at-128))
            return hashlib.sha256(f.read(min(at,128))).hexdigest()
        def forward(at):
            data={"identity":identity,"offset":at,"sampleOffsets":sample_offsets}
            if mobile: data.update(mobileTail=mobile,boundary=boundary(at))
            return json.dumps(data,separators=(",",":"))
        def valid_position(pos):
            off=pos.get("offset") if isinstance(pos,dict) else None
            return (type(off)==int and 0<=off<=info.st_size and pos.get("identity")==identity
                and pos.get("boundary")==boundary(off))
        def complete_end():
            # A partial line may itself fill the window, including split UTF-8.
            # The common path needs only the final byte.
            stop=info.st_size
            if stop:
                f.seek(stop-1)
                if f.read(1)==b"\n": return stop
            while stop:
                size=min(65536,stop); f.seek(stop-size)
                newline=f.read(size).rfind(b"\n")
                stop-=size
                if newline>=0: return stop+newline+1
                if info.st_size-stop>33554432: fail("等待 Agent 写完超长记录")
            return 0
        tail=old.get("tail")
        if mobile and tail is None and not valid_position(old): tail=mobile
        if type(tail)==int and 0<tail<=524288:
            # Read the last tail bytes before stop (EOF or an earlier page's start).
            stop=old.get("end"); restarted=False
            valid=old.get("identity")==identity and type(stop)==int and 0<=stop<=info.st_size
            if mobile and valid:
                if stop:
                    f.seek(stop-1); valid=f.read(1)==b"\n"
                if old.get("live"):
                    try: live=json.loads(old["live"])
                    except (ValueError,TypeError): live=None
                    valid=valid and valid_position(live) and stop<=live["offset"]
            if not valid:
                # A page before one of another record (replaced, cleared, or another session): start over at the end.
                restarted=stop is not None
                stop=complete_end() if mobile else info.st_size
            start=max(0,stop-tail); rows=[]
            if start>0:
                # Begin at the first record that starts inside the window; never read past stop.
                f.seek(start-1); window=f.read(stop-start+1); cut=window.find(b"\n",0,len(window)-1)
                if cut>=0:
                    start+=cut; raw=window[cut+1:]
                else:
                    # One record longer than the window: find where it begins and pass it in one step.
                    at=start-1; scanned=0
                    while at>0 and scanned<33554432:
                        size=min(65536,at); f.seek(at-size); found_at=f.read(size).rfind(b"\n")
                        if found_at>=0: at=at-size+found_at+1; break
                        at-=size; scanned+=size
                    if mobile and at and scanned>=33554432: fail("记录过长，请查看终端原始输出")
                    start=at
                    if mobile and stop-start<=524288:
                        f.seek(start); raw=f.read(stop-start)
                    else:
                        raw=b""; rows=[{"offset":start,"value":{"type":"moshi_oversized_record"}}]
            else:
                f.seek(0); raw=f.read(stop)
            # The Agent may be writing the last line; only whole lines are read.
            if stop==info.st_size: raw=raw[:raw.rfind(b"\n")+1]
            at=stop if mobile and rows else start
            for line in raw.splitlines(keepends=True):
                try: value=json.loads(line.decode("utf-8","replace"))
                except ValueError: value={"type":"moshi_invalid_record"}
                if isinstance(value,dict): rows.append({"offset":at,"value":value})
                at+=len(line)
            # end: just past the last whole line read, where the chat view goes on reading forward.
            head_rows=None
            head=old.get("head")
            if start>0 and isinstance(head,int) and not isinstance(head,bool) and 0<head<=131072:
                f.seek(0); head_rows=[]; hat=0; kept=0; scan_limit=min(start,max(head,524288))
                while hat<start and kept<head and hat<scan_limit:
                    remaining=start-hat
                    chunk_cap=min(remaining,head-kept)
                    line=f.readline(min(remaining,scan_limit-hat))
                    if not line or not line.endswith(b"\n"): break
                    line_len=len(line)
                    if line_len<=chunk_cap:
                        try: value=json.loads(line.decode("utf-8","replace"))
                        except ValueError: value={"type":"moshi_invalid_record"}
                        if isinstance(value,dict): head_rows.append({"offset":hat,"value":value})
                        kept+=line_len
                    elif line_len<=head and kept>0:
                        break
                    hat+=line_len
            result=dict(extra,available=True,agent=agent,agentSessionID=sid,identity=identity,sampleOffsets=sample_offsets,restarted=restarted,
              start=start,end=at,size=info.st_size,records=rows)
            if mobile:
                # An older page must not move the live high-water mark.
                live=(old.get("live") or forward(complete_end())) if valid else forward(at)
                result.update(mode="older" if valid else "tail",reset=not valid,hasMore=False,cursor=live)
            if head_rows: result["headRecords"]=head_rows
            native_title=read_native_title(agent,sid,root,head_rows,rows)
            if native_title: result["nativeTitle"]=native_title
            out(result)
            sys.exit(0)
        offset=old.get("offset",0)
        reset=old.get("identity")!=identity or not isinstance(offset,int) or offset<0 or offset>info.st_size
        if reset: offset=0
        f.seek(offset); raw=f.read(524288)
        # Do not consume an incomplete JSONL record, including a partial UTF-8 scalar.
        end=raw.rfind(b"\n")+1
        if end==0 and len(raw)==524288:
            # One oversized record is explicitly skipped; subsequent reads must progress.
            while raw and not raw.endswith(b"\n"):
                raw=f.readline(524288)
            end=f.tell()-offset
            rows=[{"offset":offset,"value":{"type":"moshi_oversized_record"}}]
            if mobile and not raw: end=0; rows=[]
        else:
            rows=[]; at=offset
            for line in raw[:end].splitlines(keepends=True):
                try: value=json.loads(line.decode("utf-8","replace"))
                except ValueError: value={"type":"moshi_invalid_record"}
                if isinstance(value,dict): rows.append({"offset":at,"value":value})
                at+=len(line)
        next_offset=offset+end
        result=dict(extra,available=True,agent=agent,agentSessionID=sid,identity=identity,sampleOffsets=sample_offsets,
          reset=reset,cursor=forward(next_offset),
          hasMore=next_offset<info.st_size and end>0,records=rows)
        native_title=read_native_title(agent,sid,root,None,rows)
        if native_title: result["nativeTitle"]=native_title
        out(result)
except OSError: fail("暂时无法读取此 Agent 会话记录")
`.replace(/[^\x00-\x7f]/gu, (ch) => {
  const cp = ch.codePointAt(0)!;
  return cp <= 0xffff ? `\\u${cp.toString(16).padStart(4, "0")}` : `\\U${cp.toString(16).padStart(8, "0")}`;
});
