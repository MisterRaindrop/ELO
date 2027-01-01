/*
 * The evidence follows Orca's workspace cleanup (https://github.com/stablyai/orca):
 * src/main/ipc/workspace-cleanup/workspace-cleanup-git-evidence.ts (status, upstream, unpushed
 * commits by `rev-list --not --remotes`), workspace-cleanup-merge-evidence.ts (HEAD already in the
 * base branch, a reused branch never its own base) and
 * src/main/git/worktrees/removal/worktree-at-risk-local-files.ts (ignored files the main checkout
 * has no identical copy of, with its budgets and the list of regenerable directories), ported to
 * Python so one run on a host answers for all of its repositories.
 *
 * MIT License
 *
 * Copyright (c) 2026 Lovecast Inc.
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 */

/**
 * Runs on a host as `python3 -I -B -c <script>`, one JSON request on stdin, one JSON line on
 * stdout (-I: nothing is imported from the working directory or the user's site-packages and
 * PYTHON* is ignored; -B: no bytecode is written). Paths stay bytes end to end, so a path in any
 * encoding is passed to git exactly as git listed it; git runs with argv lists, never a shell.
 *
 * - `scan`: finds the repositories of the given directories (and of the worktrees under the seed
 *   roots), lists their worktrees and gathers each linked worktree's evidence. Read-only:
 *   GIT_OPTIONAL_LOCKS=0 keeps `git status` from refreshing the index; nothing is fetched.
 * - `remove`: one worktree. It is looked up again, its evidence gathered again and compared with
 *   what the user confirmed (HEAD, branch, commits only a detached HEAD holds, submodules, status and
 *   at-risk ignored files, each with the inode, size and times of the files behind it); any
 *   difference, a lock, a tmux pane the user did not see, another repository or a mount point
 *   anywhere inside it refuses the removal. Then
 *   `git worktree remove` (--force only when asked) of that one worktree, and the branch deleted only
 *   when every commit is in the base branch or on a remote ref, compare-and-delete on its OID.
 *   `git worktree prune` is never run: it drops the records of every worktree whose directory is
 *   missing, not only the one the user chose.
 * - `settle`: what became of a removal whose answer was lost. It changes nothing: a branch that is
 *   still there may be a new one of the same name, so it is only reported.
 * - `sizes`: `du -sk` of the given worktrees.
 */
export const worktreeCleanupScript = String.raw`
import os,sys,json,time,hashlib,subprocess,stat,select,re
START=time.time()
def out(value):
    sys.stdout.buffer.write(json.dumps(value,separators=(",",":")).encode("ascii")+b"\n"); sys.stdout.flush()
def u(data): return data.decode("utf-8","surrogateescape")
def fsb(text): return text.encode("utf-8","surrogateescape")
def strict(data):
    try: data.decode("utf-8"); return True
    except UnicodeDecodeError: return False
if sys.version_info<(3,6): out({"v":1,"error":"python"}); sys.exit(0)
try: req=json.loads(sys.stdin.buffer.read().decode("utf-8","surrogateescape"))
except ValueError: req=None
if not isinstance(req,dict) or req.get("v")!=1: out({"v":1,"error":"request"}); sys.exit(0)
def number(v,default,low,high):
    return min(max(v,low),high) if isinstance(v,(int,float)) and not isinstance(v,bool) else default
DEADLINE=START+number(req.get("seconds"),60,5,600)
ENV=dict(os.environ)
for key in ("GIT_DIR","GIT_WORK_TREE","GIT_INDEX_FILE","GIT_COMMON_DIR","GIT_OBJECT_DIRECTORY","GIT_ALTERNATE_OBJECT_DIRECTORIES","GIT_NAMESPACE","GIT_CEILING_DIRECTORIES"): ENV.pop(key,None)
ENV.update({"GIT_OPTIONAL_LOCKS":"0","LC_ALL":"C","LANG":"C","GIT_TERMINAL_PROMPT":"0","GIT_PAGER":"cat","PAGER":"cat"})

# Output is read as it comes, never more than OUTPUT_LIMIT of it: git status of a worktree with a huge
# untracked tree must not be read into memory whole. Past the limit the command counts as failed
# (state unverified). select wakes at end of output, where a timed wait() would poll and sleep.
OUTPUT_LIMIT=64*1024*1024
def run(argv,timeout=30):
    left=DEADLINE-time.time()
    if left<1: return None,b"",b"deadline"
    try: proc=subprocess.Popen(argv,stdin=subprocess.DEVNULL,stdout=subprocess.PIPE,stderr=subprocess.PIPE,env=ENV)
    except OSError as error: return None,b"",fsb(str(error))
    def stop(why):
        proc.kill(); proc.wait(); proc.stdout.close(); proc.stderr.close(); return None,b"",why
    until=time.time()+min(timeout,left); out_fd=proc.stdout.fileno(); err_fd=proc.stderr.fileno()
    got={out_fd:[],err_fd:[]}; size={out_fd:0,err_fd:0}; pending={out_fd,err_fd}
    while pending:
        wait=until-time.time()
        if wait<=0: return stop(b"timeout")
        ready,_,_=select.select(list(pending),[],[],wait)
        for fd in ready:
            data=os.read(fd,65536)
            if not data: pending.discard(fd); continue
            size[fd]+=len(data)
            if fd==out_fd and size[fd]>OUTPUT_LIMIT: return stop(b"output too large")
            if fd==out_fd or size[fd]<=65536: got[fd].append(data)
    proc.stdout.close(); proc.stderr.close()
    try: proc.wait(timeout=max(1,until-time.time()))
    except subprocess.TimeoutExpired:
        proc.kill(); proc.wait(); return None,b"",b"timeout"
    return proc.returncode,b"".join(got[out_fd]),b"".join(got[err_fd])[:65536]
def git(*args,**kw): return run([b"git"]+[a if isinstance(a,bytes) else fsb(a) for a in args],**kw)
def oneline(data): return u(data).strip().replace("\n"," ")[:400]

def path_arg(value):
    if not isinstance(value,str) or not value or len(value)>4096 or "\x00" in value or "\n" in value or "\r" in value: return None
    p=os.path.expanduser(fsb(value))
    return p if os.path.isabs(p) else None
def real(p):
    try: return os.path.realpath(p)
    except (OSError,ValueError): return p
def inside(p,root): return p==root or p.startswith(root.rstrip(b"/")+b"/")
def protected(p):
    """The root, the home directory or one above it, or a top-level directory: never a worktree Moshi removes."""
    home=real(os.path.expanduser(b"~"))
    return p==b"/" or p.rstrip(b"/").count(b"/")<2 or inside(home,p)

def common_of(d):
    rc,o,e=git(b"-C",d,b"rev-parse",b"--git-common-dir",timeout=15)
    if rc!=0: return None
    c=o.strip()
    if not c: return None
    if not os.path.isabs(c): c=os.path.join(d,c)
    return real(c)

def list_worktrees(common):
    rc,o,e=git(b"--git-dir="+common,b"worktree",b"list",b"--porcelain",timeout=20)
    if rc!=0: return None,oneline(e) or "git worktree list"
    entries=[]; cur=None
    for line in o.split(b"\n"):
        if not line:
            if cur is not None: entries.append(cur); cur=None
            continue
        key,_,val=line.partition(b" ")
        if key==b"worktree": cur={"path":val}
        elif cur is None: continue
        elif key==b"HEAD": cur["head"]=u(val)
        elif key==b"branch": cur["branch"]=val
        elif key==b"detached": cur["detached"]=True
        elif key==b"bare": cur["bare"]=True
        elif key==b"locked": cur["locked"]=u(val)
        elif key==b"prunable": cur["prunable"]=u(val)
    if cur is not None: entries.append(cur)
    return entries,None

def admin_dir(path):
    try:
        with open(os.path.join(path,b".git"),"rb") as handle: text=handle.read(4096)
    except OSError: return None
    if not text.startswith(b"gitdir:"): return None
    d=text[7:].strip()
    return d if os.path.isabs(d) else os.path.join(path,d)

def record_dir(common,path):
    """A listed worktree's git directory by git's own record of it, for one whose directory is missing.
    None when two records name the same path: which of them git would delete cannot be told."""
    root=os.path.join(common,b"worktrees"); link=os.path.join(os.path.normpath(path),b".git"); found=[]
    try: names=os.listdir(root)
    except OSError: return None
    for name in names:
        d=os.path.join(root,name)
        try:
            with open(os.path.join(d,b"gitdir"),"rb") as handle: target=handle.read(4200).strip()
        except OSError: continue
        if target and os.path.normpath(os.path.join(d,target))==link: found.append(d)
    return found[0] if len(found)==1 else None

def lock_reason(entry,common):
    if "locked" in entry: return entry["locked"]
    # Older git does not print the lock in --porcelain; its marker file is the lock itself.
    d=admin_dir(entry["path"])
    if d is None: return None
    try:
        with open(os.path.join(d,b"locked"),"rb") as handle: return u(handle.read(1000)).strip()
    except OSError: return None

def short_branch(ref): return ref[11:] if ref and ref.startswith(b"refs/heads/") else None

def resolve(common,ref):
    rc,o,e=git(b"--git-dir="+common,b"rev-parse",b"--verify",b"--quiet",ref+b"^{commit}",timeout=15)
    return u(o).strip() if rc==0 and o.strip() else None

def base_refs(common):
    """The default branch, locally and on each remote: the first of origin/HEAD, another remote's HEAD, main, master."""
    rc,o,e=git(b"--git-dir="+common,b"for-each-ref",b"--format=%(refname)%00%(symref)",b"refs/remotes",b"refs/heads",timeout=20)
    if rc!=0: return []
    refs=set(); heads={}
    for line in o.split(b"\n"):
        name,_,target=line.partition(b"\x00")
        if not name: continue
        refs.add(name)
        if name.startswith(b"refs/remotes/") and name.endswith(b"/HEAD") and target:
            heads[name[13:-5]]=target
    default=None
    for remote in sorted(heads,key=lambda r:(r!=b"origin",r)):
        prefix=b"refs/remotes/"+remote+b"/"
        if heads[remote].startswith(prefix): default=heads[remote][len(prefix):]; break
    if default is None:
        for name in (b"main",b"master"):
            if b"refs/heads/"+name in refs or b"refs/remotes/origin/"+name in refs: default=name; break
    if default is None: return []
    out_refs=[]
    if b"refs/heads/"+default in refs: out_refs.append((default,b"refs/heads/"+default))
    for remote in sorted(set(heads)|{b"origin"},key=lambda r:(r!=b"origin",r)):
        ref=b"refs/remotes/"+remote+b"/"+default
        if ref in refs: out_refs.append((default,ref))
    result=[]
    for family,ref in out_refs:
        oid=resolve(common,ref)
        if oid: result.append({"family":family,"ref":ref,"oid":oid,"label":u(ref[11:] if ref.startswith(b"refs/heads/") else ref[13:])})
    return result

def landed_in(common,head_oid,branch,bases):
    """The base branch already holding HEAD; a reused branch (main checked out here) is never its own base."""
    for base in bases:
        if branch is not None and base["family"]==branch: continue
        rc,o,e=git(b"--git-dir="+common,b"merge-base",b"--is-ancestor",fsb(head_oid),fsb(base["oid"]),timeout=20)
        if rc==0: return base["label"]
    return None

def commit_facts(ev,common,head,branch,bases):
    """By OID against the repository, so a worktree whose directory is gone is answered too."""
    ev["landed"]=landed_in(common,head,branch,bases)
    ev["unpushed"]=count(b"--git-dir="+common,b"rev-list",b"--count",fsb(head),b"--not",b"--remotes")
    if branch is None: ev["detachedCommits"]=only_here(common,head)

def only_here(common,head):
    """How many commits no branch, tag or remote reaches: a detached HEAD is the last name they have."""
    return count(b"--git-dir="+common,b"rev-list",b"--count",fsb(head),b"--not",b"--branches",b"--tags",b"--remotes")

def count(*args):
    rc,o,e=git(*args,timeout=30)
    if rc!=0: return None
    try: return int(o.strip())
    except ValueError: return None

def parse_status(data):
    info={"changes":[],"upstream":None,"ahead":None,"behind":None,"oid":None,"head":None}
    records=data.split(b"\x00"); i=0; entries=[]
    while i<len(records):
        rec=records[i]; i+=1
        if not rec: continue
        if rec.startswith(b"# "):
            key,_,val=rec[2:].partition(b" ")
            if key==b"branch.oid": info["oid"]=u(val)
            elif key==b"branch.head": info["head"]=u(val)
            elif key==b"branch.upstream": info["upstream"]=u(val)
            elif key==b"branch.ab":
                parts=val.split(b" ")
                try: info["ahead"]=int(parts[0][1:]); info["behind"]=int(parts[1][1:])
                except (ValueError,IndexError): pass
            continue
        kind=rec[:2]
        if kind==b"1 ": parts=rec.split(b" ",8); xy=parts[1] if len(parts)>1 else b".."; p=parts[8] if len(parts)>8 else b""
        elif kind==b"2 ":
            parts=rec.split(b" ",9); xy=parts[1] if len(parts)>1 else b".."; p=parts[9] if len(parts)>9 else b""
            i+=1
        elif kind==b"u ": parts=rec.split(b" ",10); xy=parts[1] if len(parts)>1 else b"UU"; p=parts[10] if len(parts)>10 else b""
        elif kind==b"? ": xy=b"??"; p=rec[2:]
        else: continue
        entries.append(rec)
        info["changes"].append((u(xy).replace(".", " "),u(p)))
        info.setdefault("raw",[]).append(p)
    info["entries"]=entries
    return info

# Every file behind a confirmation is covered, or the row cannot be deleted from here at all. The
# request may only lower the limit (tests do).
DIGEST_LIMIT=int(number(req.get("digestLimit"),200000,10,200000))

def stat_line(path):
    """Inode, mode, size and both times: ctime moves on any write, even one that puts mtime back."""
    try: st=os.lstat(path)
    except OSError: return b"?"
    return ("%d:%d:%d:%d:%d" % (st.st_ino,st.st_mode,st.st_size,st.st_mtime_ns,st.st_ctime_ns)).encode()

def status_digest(path,st):
    """What git status says plus each changed file's stat line: an edit after confirmation changes it.
    Returns the digest and whether it covers every changed file."""
    raw=st.get("raw") or []
    h=hashlib.sha1(b"\x00".join(st["entries"]))
    for p in raw[:DIGEST_LIMIT]: h.update(b"\x00"+p+b"\x00"+stat_line(os.path.join(path,p)))
    return h.hexdigest(),len(raw)<=DIGEST_LIMIT

# ── ignored files the main checkout has no copy of (Orca's at-risk local files) ──
# Narrower than Orca's list: only what a package manager or tool cache rebuilds by itself. Names
# such as build, dist, out, target, vendor, .cache or coverage can hold the only copy of something,
# so they are compared with the main checkout like any other ignored directory.
REGENERABLE=set(x.encode() for x in ["node_modules","bower_components",".pnpm-store",".next",".nuxt",".svelte-kit",".angular",".expo",".vite",".vite-cache",".turbo",".parcel-cache",".gradle",".dart_tool","Pods",".terraform","DerivedData",".venv","venv","__pycache__",".pytest_cache",".mypy_cache",".ruff_cache",".tox",".nyc_output"])
DISPOSABLE=set(x.encode() for x in [".DS_Store","Thumbs.db","desktop.ini",".eslintcache"])
# Not *.log: a run's log can be the only copy of what happened, so it is compared like other files.
DISPOSABLE_SUFFIX=(b".pyc",b".pyo",b".tsbuildinfo")
def regenerable_entry(name,is_dir): return name in REGENERABLE if is_dir else (name in DISPOSABLE or name.endswith(DISPOSABLE_SUFFIX))
def regenerable_path(rel):
    is_dir=rel.endswith(b"/"); segs=[s for s in rel.split(b"/") if s]
    name=segs.pop() if segs else b""
    return any(s in REGENERABLE for s in segs) or regenerable_entry(name,is_dir)

class Budget:
    def __init__(self,root): self.entries=1000; self.bytes=32*1024*1024; self.until=min(DEADLINE,time.time()+8); self.root=root
    def spend(self):
        self.entries-=1
        return self.entries>=0 and time.time()<self.until
    def left(self): return self.entries>0 and time.time()<self.until

def file_verdict(wt_file,size,main_file,budget):
    try: resolved=os.path.realpath(main_file); info=os.stat(resolved)
    except FileNotFoundError: return "unsaved"
    except NotADirectoryError: return "unsaved"
    except OSError: return "unknown"
    # A main-checkout symlink into this worktree is no copy: removal deletes what it points at.
    if inside(resolved,budget.root): return "unsaved"
    if not stat.S_ISREG(info.st_mode) or info.st_size!=size: return "unsaved"
    if size>4*1024*1024 or size*2>budget.bytes: return "unknown"
    budget.bytes-=size*2
    try:
        with open(wt_file,"rb") as a, open(resolved,"rb") as b: return "saved" if a.read()==b.read() else "unsaved"
    except OSError: return "unknown"

def entry_verdict(wt_entry,main_entry,budget):
    if not budget.spend(): return "unknown"
    try: info=os.lstat(wt_entry)
    except OSError: return "unknown"
    # Removal unlinks a symlink without touching its target.
    if stat.S_ISLNK(info.st_mode): return "saved"
    if stat.S_ISDIR(info.st_mode):
        try: names=sorted(os.listdir(wt_entry))
        except OSError: return "unknown"
        for name in names:
            child=os.path.join(wt_entry,name)
            try: is_dir=stat.S_ISDIR(os.lstat(child).st_mode)
            except OSError: return "unknown"
            if regenerable_entry(name,is_dir):
                if not budget.spend(): return "unknown"
                continue
            verdict=entry_verdict(child,os.path.join(main_entry,name),budget)
            if verdict!="saved": return verdict
        return "saved"
    if stat.S_ISREG(info.st_mode): return file_verdict(wt_entry,info.st_size,main_entry,budget)
    return "saved"

def at_risk_files(path,main):
    rc,o,e=git(b"-C",path,b"ls-files",b"-z",b"--others",b"--ignored",b"--exclude-standard",b"--directory",b"--no-empty-directory",timeout=20)
    if rc!=0: return {"count":0,"samples":[],"paths":[],"complete":False}
    listed=[]; complete=True; regenerable=[]
    for rel in o.split(b"\x00"):
        if rel and regenerable_path(rel):
            if len(regenerable)<1000: regenerable.append(rel)
        elif rel:
            listed.append(rel)
            if len(listed)>=5000: complete=False; break
    risky=[]
    if main is None: risky=listed
    else:
        budget=Budget(real(path))
        for rel in listed:
            if not budget.left(): complete=False; break
            verdict=entry_verdict(os.path.join(path,rel),os.path.join(main,rel),budget)
            if verdict=="unsaved": risky.append(rel)
            elif verdict=="unknown": complete=False
    def rank(rel):
        name=rel.rstrip(b"/").split(b"/")[-1]
        return (0 if name.startswith(b".env") else 1,rel.count(b"/"),rel)
    risky.sort(key=rank)
    digest,covered=snapshot_digest(path,risky,complete)
    # Regenerable directories are not compared (Orca's rule); they are named so the confirmation says they go.
    top=sorted(set(regenerable),key=lambda r:(r.rstrip(b"/").count(b"/"),r))
    return {"count":len(risky),"samples":[u(p) for p in risky[:3]],"paths":[u(p) for p in risky[:200]],"complete":complete,
            "digest":digest,"covered":covered,"regenerable":[u(p) for p in top[:5]],"regenerableCount":len(top)}

def snapshot_digest(root,rels,complete):
    """The at-risk paths with the stat line of every file under them: a file edited, added or removed
    after the user confirmed changes it. Returns the digest and whether it covers every file."""
    h=hashlib.sha1(); seen=0
    for rel in sorted(rels):
        stack=[rel]
        while stack:
            r=stack.pop(); full=os.path.join(root,r)
            h.update(r+b"\x00"+stat_line(full)+b"\x00")
            seen+=1
            if seen>DIGEST_LIMIT: return h.hexdigest(),False
            if os.path.isdir(full) and not os.path.islink(full):
                try: names=sorted(os.listdir(full))
                except OSError: return h.hexdigest(),False
                stack.extend(os.path.join(r,n) for n in reversed(names))
    h.update(b"c" if complete else b"i")
    return h.hexdigest(),True

def has_submodules(path,admin):
    """Whether the worktree has submodule repositories of its own. A deinitialized submodule leaves
    nothing in the checkout, but its repository stays in the worktree's git directory, with commits
    that may exist nowhere else: git refuses to remove it without --force, as for one checked out
    (but not once the worktree's directory is missing). One never initialized has no repository; git
    removes the worktree, and nothing is lost. A git directory that cannot be found may hold some."""
    if admin is None or os.path.isdir(os.path.join(admin,b"modules")): return True
    modules=os.path.join(path,b".gitmodules")
    if not os.path.isfile(modules): return False
    rc,o,e=git(b"-C",path,b"config",b"-z",b"--file",b".gitmodules",b"--get-regexp",b"^submodule\\..*\\.path$",timeout=10)
    if rc!=0: return True
    for record in o.split(b"\x00"):
        _,_,sub=record.partition(b"\n")
        if sub and os.path.exists(os.path.join(path,sub,b".git")): return True
    return False

def own_commits(d):
    """How many commits the repository at d has that none of its remotes does; None when it cannot be told."""
    # A work tree that exists: git changes into it first, and the submodule's own may be gone.
    at=[b"--git-dir="+d,b"--work-tree=/",b"rev-list"]
    n=count(*(at+[b"--count",b"--exclude=refs/tags/*",b"--all",b"HEAD",b"--not",b"--remotes"]))
    if n is None: return None
    # Tags fetched with it often name commits on no remote branch. One made here was once its HEAD.
    rc,tagged,e=git(*(at+[b"--tags",b"--not",b"--remotes",b"--exclude=refs/tags/*",b"--all",b"HEAD"]),timeout=30)
    if rc!=0: return None
    if not tagged: return n
    rc,seen,e=git(*(at+[b"--no-walk",b"--reflog"]),timeout=30)
    return None if rc!=0 else n+len(set(tagged.split())&set(seen.split()))

def submodule_commits(admin):
    """How many commits only the worktree's submodule repositories have, whose git directories go with it;
    None when it cannot be told."""
    if admin is None: return None
    total=0; stack=[os.path.join(admin,b"modules")]
    while stack:
        d=stack.pop()
        try: entries=list(os.scandir(d))
        except FileNotFoundError: continue
        except OSError: return None
        names=set(entry.name for entry in entries)
        if b"HEAD" in names and b"objects" in names and b"refs" in names:
            n=own_commits(d)
            if n is None: return None
            total+=n; stack.append(os.path.join(d,b"modules"))
        else: stack.extend(entry.path for entry in entries if entry.is_dir(follow_symlinks=False))
    return total

def mtime(p):
    try: return os.stat(p).st_mtime
    except OSError: return 0

def evidence(entry,common,main,bases,all_reals):
    path=entry["path"]; branch=short_branch(entry.get("branch"))
    ev={"path":u(path),"utf8":strict(path),"head":entry.get("head"),"branch":u(branch) if branch is not None else None,
        "detached":branch is None,"locked":lock_reason(entry,common),"missing":not os.path.isdir(path)}
    if ev["missing"]:
        ev["real"]=u(path)
        if ev["head"]: commit_facts(ev,common,ev["head"],branch,bases)
        ev["submodules"]=has_submodules(path,record_dir(common,path))
        return ev
    rp=real(path); ev["real"]=u(rp)
    ev["protected"]=protected(rp) or os.path.islink(path)
    ev["nested"]=[u(other) for other in all_reals if other!=rp and inside(other,rp)]
    d=admin_dir(path)
    if d is not None:
        times=[mtime(os.path.join(d,name)) for name in (b"index",b"HEAD",os.path.join(b"logs",b"HEAD"))]+[mtime(path)]
        ev["activity"]=int(max(times)*1000) or None
        created=mtime(os.path.join(d,b"commondir"))
        ev["created"]=int(created*1000) or None
    rc,o,e=git(b"-C",path,b"status",b"--porcelain=v2",b"--branch",b"-z",b"--untracked-files=all",b"--ignore-submodules=none",timeout=60)
    if rc!=0:
        ev["status"]={"ok":False,"error":oneline(e) or "git status"}; return ev
    st=parse_status(o)
    digest,covered=status_digest(path,st)
    ev["status"]={"ok":True,"changes":len(st["changes"]),"samples":[[xy,p] for xy,p in st["changes"][:20]],"digest":digest,"covered":covered}
    if st["oid"] and st["oid"]!="(initial)": ev["head"]=st["oid"]
    ev["upstream"]=st["upstream"]; ev["ahead"]=st["ahead"]; ev["behind"]=st["behind"]
    if ev["head"]: commit_facts(ev,common,ev["head"],branch,bases)
    ev["ignored"]=at_risk_files(path,main)
    ev["submodules"]=has_submodules(path,d)
    return ev

def find_tmux():
    home=os.environ.get("HOME","")
    dirs=os.environ.get("PATH","").split(os.pathsep)+["/opt/homebrew/bin","/usr/local/bin","/usr/bin","/bin","/snap/bin","/home/linuxbrew/.linuxbrew/bin","/run/current-system/sw/bin","/nix/var/nix/profiles/default/bin"]
    if home: dirs+=[os.path.join(home,".local","bin"),os.path.join(home,"bin"),os.path.join(home,".nix-profile","bin")]
    for d in dirs:
        if d:
            candidate=os.path.join(fsb(d),b"tmux")
            if os.path.isfile(candidate) and os.access(candidate,os.X_OK): return candidate
    return None

TMUX_OPTIONS_WITH_VALUE=(b"-c",b"-f",b"-T")

def tmux_servers(sockets_dir):
    """The sockets of the tmux servers this user runs, from the process list: a server started with
    -S elsewhere or -L under another name is found too. None when the process list cannot be read."""
    rc,o,e=run([b"ps",b"-e",b"-o",b"uid=,args="],timeout=10)
    if rc!=0: return None
    uid=os.getuid(); found=set()
    for line in o.split(b"\n"):
        parts=line.strip().split(None,1)
        if len(parts)<2: continue
        try:
            if int(parts[0])!=uid: continue
        except ValueError: continue
        args=parts[1]
        # On Linux a server renames itself "tmux: server (<socket>)".
        if args.startswith(b"tmux: server (") and args.endswith(b")"):
            found.add(real(args[len(b"tmux: server ("):-1])); continue
        words=args.split()
        if not words or os.path.basename(words[0])!=b"tmux": continue
        socket=os.path.join(sockets_dir,b"default"); i=1
        while i<len(words) and words[i].startswith(b"-"):
            word=words[i]
            if word in (b"-S",b"-L") and i+1<len(words):
                socket=words[i+1] if word==b"-S" else os.path.join(sockets_dir,words[i+1]); i+=2; continue
            if word.startswith(b"-S") and len(word)>2: socket=word[2:]
            elif word.startswith(b"-L") and len(word)>2: socket=os.path.join(sockets_dir,word[2:])
            elif word in TMUX_OPTIONS_WITH_VALUE: i+=1
            i+=1
        found.add(real(socket))
    return found

def tmux_panes(roots):
    """Panes inside the given worktrees from every tmux server this user runs; None when a server is
    running that cannot be read (or tmux to read it is missing)."""
    if req.get("tmux") is not True: return []
    sockets_dir=os.path.join(fsb(os.environ.get("TMUX_TMPDIR") or "/tmp"),fsb("tmux-%d" % os.getuid()))
    default=real(os.path.join(sockets_dir,b"default"))
    servers=tmux_servers(sockets_dir)
    listed=set()
    try:
        for name in os.listdir(sockets_dir):
            full=os.path.join(sockets_dir,name)
            try:
                if stat.S_ISSOCK(os.lstat(full).st_mode): listed.add(real(full))
            except OSError: pass
    except FileNotFoundError: pass
    except OSError: return None
    # Without the process list, the sockets in tmux's own directory are all that can be known.
    running=servers if servers is not None else set()
    sockets=sorted(running|listed)
    if not sockets: return []
    binary=find_tmux()
    if binary is None: return None
    panes=[]
    for socket in sockets:
        rc,o,e=run([binary,b"-S",socket,b"list-panes",b"-a",b"-F",b"#{session_name}\t#{pane_id}\t#{pane_current_path}"],timeout=10)
        if rc!=0:
            text=e.lower()
            # A socket left behind by a server that is gone answers nothing; a running server that does not answer is unknown.
            if socket not in running and (b"no server running" in text or b"connection refused" in text or b"no such file" in text): continue
            return None
        # Moshi's tmux sessions are on the default server; one elsewhere is named with its socket.
        if socket==default: label=b""
        elif os.path.dirname(socket)==real(sockets_dir): label=os.path.basename(socket)+b":"
        else: label=socket+b":"
        for line in o.split(b"\n"):
            parts=line.split(b"\t")
            if len(parts)<3 or not parts[2]: continue
            rp=real(parts[2])
            if any(inside(rp,root) or inside(parts[2],root) for root in roots):
                panes.append({"session":u(label+parts[0]),"pane":u(label+parts[1]),"path":u(rp)})
    return panes

def declared_submodules(path):
    paths=set()
    if not os.path.isfile(os.path.join(path,b".gitmodules")): return paths
    rc,o,e=git(b"-C",path,b"config",b"-z",b"--file",b".gitmodules",b"--get-regexp",b"^submodule\\..*\\.path$",timeout=10)
    if rc!=0: return paths
    for record in o.split(b"\x00"):
        _,_,sub=record.partition(b"\n")
        if sub: paths.add(os.path.normpath(os.path.join(path,sub)))
    return paths

def is_spm_cache_repo(root,target,ignored_cache):
    """SwiftPM (.build/{checkouts,repositories}) and Xcode (DerivedData/SourcePackages/{checkouts,repositories})
    keep git dependency mirrors and checkouts inside gitignored build caches."""
    try: rel=os.path.relpath(target,root)
    except ValueError: return False
    parts=[p for p in rel.split(b"/") if p and p!=b"."]
    cache_root=None
    for i in range(len(parts)-1):
        if parts[i]==b".build" and parts[i+1] in (b"checkouts",b"repositories"):
            cache_root=b"/".join(parts[:i+1]); break
        if parts[i]==b"DerivedData" and i+2<len(parts) and parts[i+1]==b"SourcePackages" and parts[i+2] in (b"checkouts",b"repositories"):
            cache_root=b"/".join(parts[:i+1]); break
    if cache_root is None: return False
    if cache_root not in ignored_cache:
        rc,_,_=git(b"-C",root,b"check-ignore",b"-q",b"--",cache_root,timeout=10)
        ignored_cache[cache_root]=(rc==0)
    return ignored_cache[cache_root]

def mount_in(path):
    """A mount point at or below path by Linux's own list: a directory bound from the same filesystem has its device number."""
    rp=real(path)
    try:
        with open("/proc/self/mountinfo","rb") as handle: lines=handle.read().split(b"\n")
    except OSError: return None
    for line in lines:
        parts=line.split(b" ")
        if len(parts)<5: continue
        at=re.sub(br"\\([0-7]{3})",lambda m: bytes([int(m.group(1),8)&255]),parts[4])
        if inside(at,rp): return at
    return None

def nested_repository(path,common):
    """What a removal of the worktree would take along besides its own files: ("nested", path) for
    another repository below it (a .git file, directory or link, or a bare repository's HEAD, objects
    and refs), ("mount", path) for a directory on another filesystem (git deletes recursively without
    stopping at mount points), ("unknown", None) when the walk could not finish, None otherwise. Only
    a declared submodule whose git file points into this repository, or a gitignored SwiftPM/Xcode
    dependency cache, is the worktree's own."""
    try: root_dev=os.lstat(path).st_dev
    except OSError: return ("unknown",None)
    mounted=mount_in(path)
    if mounted is not None: return ("mount",mounted)
    submodules=declared_submodules(path)
    ignored_cache={}
    left=3000000; until=min(DEADLINE-30,time.time()+120)
    stack=[path]
    while stack:
        d=stack.pop()
        try: entries=list(os.scandir(d))
        except OSError: return ("unknown",None)
        if d!=path:
            names=set(entry.name for entry in entries)
            if b"HEAD" in names and b"objects" in names and b"refs" in names:
                if not is_spm_cache_repo(path,d,ignored_cache): return ("nested",d)
        for entry in entries:
            left-=1
            if left<0 or time.time()>until: return ("unknown",None)
            try:
                is_link=entry.is_symlink()
                is_dir=entry.is_dir(follow_symlinks=False)
            except OSError: return ("unknown",None)
            if entry.name==b".git":
                if d==path: continue
                if is_link or is_dir:
                    if not is_spm_cache_repo(path,d,ignored_cache): return ("nested",entry.path)
                    continue
                target=admin_dir(d)
                if target is None: continue
                if os.path.normpath(d) in submodules and inside(real(target),common): continue
                if is_spm_cache_repo(path,d,ignored_cache): continue
                return ("nested",entry.path)
            if is_dir:
                try: dev=entry.stat(follow_symlinks=False).st_dev
                except OSError: return ("unknown",None)
                if dev!=root_dev: return ("mount",entry.path)
                stack.append(entry.path)
    return None

def op_scan():
    dirs=[]
    for value in (req.get("dirs") or [])[:2000]:
        p=path_arg(value)
        if p is not None: dirs.append(p)
    for value in (req.get("seedRoots") or [])[:20]:
        p=path_arg(value)
        if p is None or not os.path.isdir(p): continue
        try:
            for child in sorted(os.listdir(p))[:2000]:
                if child.startswith(b"."): continue
                full=os.path.join(p,child)
                if os.path.isdir(full): dirs.append(full)
        except OSError: pass
    only=None
    if isinstance(req.get("only"),str):
        only=path_arg(req["only"])
        if only is None: out({"v":1,"error":"request"}); return
    repos={}; order=[]
    for d in dirs:
        # A session's directory can be a subdirectory that is gone since; its repository is not.
        for _ in range(4):
            if os.path.isdir(d) or os.path.dirname(d)==d: break
            d=os.path.dirname(d)
        if not os.path.isdir(d) or time.time()>DEADLINE-5: continue
        c=common_of(d)
        if c is None or c in repos: continue
        repos[c]=None; order.append(c)
        if len(order)>=300: break
    listed=[]; repo_out=[]
    for c in order:
        entries,error=list_worktrees(c)
        if entries is None:
            repo_out.append({"common":u(c),"error":error}); continue
        first=entries[0] if entries else None
        main=None if first is None or first.get("bare") else first["path"]
        repo_out.append({"common":u(c),"main":u(main) if main is not None else None})
        listed.append((c,main,entries))
    all_reals=[]
    for c,main,entries in listed:
        for entry in entries: all_reals.append(real(entry["path"]))
    worktrees=[]; truncated=False
    for c,main,entries in listed:
        linked=[entry for entry in entries[1:] if not entry.get("bare")]
        if only is not None:
            linked=[entry for entry in linked if entry["path"]==only or real(entry["path"])==real(only)]
        if not linked: continue
        bases=base_refs(c)
        for entry in linked:
            if time.time()>DEADLINE-3:
                truncated=True
                worktrees.append({"common":u(c),"path":u(entry["path"]),"real":u(real(entry["path"])),"utf8":strict(entry["path"]),"head":entry.get("head"),
                    "branch":u(short_branch(entry.get("branch"))) if short_branch(entry.get("branch")) is not None else None,"detached":short_branch(entry.get("branch")) is None,
                    "locked":lock_reason(entry,c),"missing":not os.path.isdir(entry["path"]),"status":{"ok":False,"error":"timeout"}})
                continue
            ev=evidence(entry,c,main,bases,all_reals)
            ev["common"]=u(c)
            if ev.get("branch") is not None and ev.get("head"):
                safe=ev.get("landed") is not None or ev.get("unpushed")==0
                ev["branchSafe"]=bool(safe)
            if req.get("checkNested") is True and not ev.get("missing") and not ev.get("protected") and not ev.get("nested"):
                found=nested_repository(entry["path"],c)
                if found is not None:
                    kind,where=found
                    ev["nestedBlocker"]={"code":"nested-unknown" if kind=="unknown" else kind,**({"path":u(where)} if where is not None else {})}
            if req.get("submoduleCommits") is True and ev.get("submodules"): ev["submoduleCommits"]=submodule_commits(record_dir(c,entry["path"]))
            worktrees.append(ev)
    roots=[fsb(w["real"]) for w in worktrees if not w.get("missing")]
    panes=tmux_panes(roots) if roots else []
    probes={}
    for probe in (req.get("probes") or [])[:4000]:
        if not isinstance(probe,dict) or not isinstance(probe.get("k"),str): continue
        p=path_arg(probe.get("p"))
        probes[probe["k"]]=u(real(p)) if p is not None and os.path.exists(p) else None
    out({"v":1,"ok":True,"repos":repo_out,"worktrees":worktrees,"tmux":panes,"probes":probes,"truncated":truncated})

def refuse(code,message=""): out({"v":1,"ok":False,"code":code,"error":message})

STAGES={}; stage_start=time.monotonic()
def stage(name):
    """Ends a stage of the removal: its milliseconds, for the service's timing log."""
    global stage_start
    now=time.monotonic(); STAGES[name]=int((now-stage_start)*1000); stage_start=now

def unseen_loss(common,path,expect):
    """What changed since the user confirmed that neither git status nor the files show, and would be
    lost with the worktree: a HEAD that moved, commits left with no other name, a submodule's
    repository. Asked last, because the walk through the worktree can take minutes."""
    entries,error=list_worktrees(common)
    now=next((entry for entry in entries or [] if entry["path"]==path),None)
    if now is None or now.get("head")!=expect.get("head"): return "head"
    branch=short_branch(now.get("branch"))
    if (u(branch) if branch is not None else None)!=expect.get("branch"): return "branch"
    if branch is None and now.get("head") and only_here(common,now["head"])!=expect.get("detachedCommits"): return "detached"
    admin=record_dir(common,path)
    if has_submodules(path,admin):
        if expect.get("submodules") is not True: return "submodules"
        if "submoduleCommits" in expect and submodule_commits(admin)!=expect["submoduleCommits"]: return "submodules"
    return None

def op_remove():
    common=path_arg(req.get("common")); path=path_arg(req.get("path")); expect=req.get("expect")
    if common is None or path is None or not isinstance(expect,dict): return refuse("request")
    entries,error=list_worktrees(common)
    if entries is None: return refuse("git",error)
    match=[i for i,entry in enumerate(entries) if entry["path"]==path]
    if not match:
        # A worktree whose directory was already gone may have lost its record since (git gc prunes
        # them too): the record is what the user asked to drop, so only the branch is left.
        if expect.get("missing") is True and not os.path.isdir(path) and isinstance(expect.get("branch"),str) and isinstance(expect.get("head"),str):
            return finish(common,fsb(expect["branch"]),expect["head"],req.get("deleteBranch") is True)
        if expect.get("missing") is True and not os.path.isdir(path):
            return finish(common,None,None,False)
        return refuse("missing")
    index=match[0]; entry=entries[index]
    if index==0 or entry.get("bare"): return refuse("main")
    if lock_reason(entry,common) is not None: return refuse("locked")
    first=entries[0]; main=None if first.get("bare") else first["path"]
    branch=short_branch(entry.get("branch"))
    if (u(branch) if branch is not None else None)!=expect.get("branch"): return refuse("changed","branch")
    if expect.get("missing") is True:
        if os.path.isdir(path): return refuse("changed","exists")
        unseen=unseen_loss(common,path,expect)
        if unseen is not None: return refuse("changed",unseen)
        # Only this record: worktree remove drops one whose directory is gone (prune would drop all such).
        rc,o,e=git(b"--git-dir="+common,b"worktree",b"remove",b"--",path,timeout=60)
        if rc!=0: return refuse("git",oneline(e) or "git worktree remove")
        after,error=list_worktrees(common)
        if after is None or any(other["path"]==path for other in after): return refuse("locked")
        stage("gitRemove")
        return finish(common,branch,entry.get("head"),req.get("deleteBranch") is True)
    if not os.path.isdir(path): return refuse("missing")
    # A worktree replaced by a symlink, or one at the root or above the home directory, is not touched.
    if os.path.islink(path) or protected(real(path)): return refuse("protected")
    others=[real(p) for p in (path_arg(v) for v in (req.get("others") or [])[:5000]) if p is not None]
    all_reals=[real(e["path"]) for e in entries]+others
    found=nested_repository(path,common)
    stage("nested")
    if found is not None:
        kind,where=found
        if kind=="unknown": return refuse("nested-unknown")
        return refuse(kind,u(where))
    # The panes the user was shown (by server, session and pane), and no other.
    allowed=set(x for x in (req.get("allowPanes") or []) if isinstance(x,str))
    panes=tmux_panes([real(path)])
    if panes is None: return refuse("tmux")
    if any(p["session"]+"\t"+p["pane"] not in allowed for p in panes): return refuse("running")
    # The files last: the walk can take minutes, and --force would take along what was saved meanwhile.
    bases=base_refs(common)
    ev=evidence(entry,common,main,bases,all_reals)
    status=ev.get("status") or {}
    if not status.get("ok"): return refuse("changed","status")
    if status.get("covered") is not True or (ev.get("ignored") or {}).get("covered") is not True: return refuse("too-many")
    if ev.get("head")!=expect.get("head"): return refuse("changed","head")
    if "unpushed" in expect and (ev.get("unpushed")!=expect.get("unpushed") or ev.get("landed")!=expect.get("landed")): return refuse("changed","unpushed")
    if status.get("digest")!=expect.get("status"): return refuse("changed","status")
    ignored=ev.get("ignored") or {}
    if ignored.get("digest")!=expect.get("ignored"): return refuse("changed","ignored")
    if ev.get("nested"): return refuse("nested")
    stage("evidence")
    unseen=unseen_loss(common,path,expect)
    if unseen is not None: return refuse("changed",unseen)
    stage("recheck")
    args=[b"--git-dir="+common,b"worktree",b"remove"]
    if req.get("force") is True: args.append(b"--force")
    rc,o,e=git(*(args+[b"--",path]),timeout=300)
    stage("gitRemove")
    if rc!=0: return refuse("git",oneline(e) or "git worktree remove")
    return finish(common,branch,ev.get("head"),req.get("deleteBranch") is True)

def finish(common,branch,head,delete_branch):
    result={"v":1,"ok":True,"removed":True}
    if branch is not None:
        kept=keep_reason(common,branch,head) if delete_branch else "option"
        result["branch"]={"name":u(branch),"outcome":"deleted"} if kept is None else {"name":u(branch),"outcome":"kept","reason":kept}
        stage("branch")
    result["stages"]=STAGES; out(result)

def keep_reason(common,branch,head):
    """Deletes the branch when that loses nothing and answers None, or answers why it was kept."""
    ref=b"refs/heads/"+branch
    oid=resolve(common,ref)
    if oid is None: return "gone"
    if oid!=head: return "moved"
    entries,error=list_worktrees(common)
    if entries is None or any(entry.get("branch")==ref for entry in entries): return "checked-out"
    bases=base_refs(common)
    safe=False
    for base in bases:
        if base["family"]==branch: continue
        rc,o,e=git(b"--git-dir="+common,b"merge-base",b"--is-ancestor",fsb(oid),fsb(base["oid"]),timeout=30)
        if rc==0: safe=True; break
    if not safe:
        n=count(b"--git-dir="+common,b"rev-list",b"--count",fsb(oid),b"--not",b"--remotes")
        safe=n==0
    if not safe: return "unmerged"
    # Compare-and-delete: a commit that lands on the branch now keeps it.
    rc,o,e=git(b"--git-dir="+common,b"update-ref",b"-d",ref,fsb(oid),timeout=30)
    if rc!=0: return "moved"
    git(b"--git-dir="+common,b"config",b"--remove-section",b"branch."+branch,timeout=15)
    return None

def op_settle():
    common=path_arg(req.get("common")); path=path_arg(req.get("path")); branch=req.get("branch")
    if common is None or path is None: return refuse("request")
    entries,error=list_worktrees(common)
    if entries is None: return refuse("git",error)
    listed=any(entry["path"]==path for entry in entries)
    if listed or os.path.lexists(path): return out({"v":1,"ok":True,"removed":False,"listed":listed})
    result={"v":1,"ok":True,"removed":True}
    if isinstance(branch,str):
        wanted=req.get("deleteBranch") is True
        gone=wanted and resolve(common,b"refs/heads/"+fsb(branch)) is None
        result["branch"]={"name":branch,"outcome":"deleted"} if gone else {"name":branch,"outcome":"kept","reason":"interrupted" if wanted else "option"}
    out(result)

def op_sizes():
    sizes={}
    for value in (req.get("paths") or [])[:2000]:
        p=path_arg(value)
        if p is None: continue
        if not os.path.isdir(p): sizes[value]=None; continue
        rc,o,e=run([b"du",b"-sk",b"--",p],timeout=120)
        try: sizes[value]=int(o.split(b"\t")[0].split()[0])*1024 if o else None
        except (ValueError,IndexError): sizes[value]=None
    out({"v":1,"ok":True,"sizes":sizes})

op=req.get("op")
if op=="scan": op_scan()
elif op=="remove": op_remove()
elif op=="settle": op_settle()
elif op=="sizes": op_sizes()
else: out({"v":1,"error":"request"})
`;
