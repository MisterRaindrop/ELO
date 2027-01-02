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
 *   difference, a lock, a tmux pane the user did not see, another repository, a mount point or files
 *   this user may not delete anywhere inside it refuses the removal. Then
 *   `git worktree remove` (--force only when asked) of that one worktree, what git could not delete of
 *   it (files in read-only directories) after git has dropped its record, and the branch deleted only
 *   when every commit is in the base branch or on a remote ref, compare-and-delete on its OID.
 *   `git worktree prune` is never run: it drops the records of every worktree whose directory is
 *   missing, not only the one the user chose.
 *   With `trash`, a worktree without submodules on the same filesystem is moved there first, looked at
 *   once more where nothing that knows its path still writes, and only then is git's record of it
 *   dropped (see Trash). It is gone from its place in a moment; its files are deleted later, by `gc`.
 * - `settle`: what became of a removal whose answer was lost. It changes nothing: a branch that is
 *   still there may be a new one of the same name, so it is only reported. Only a worktree left in the
 *   trash half-way is put back, or taken on to the end when all of it had been checked by then.
 * - `gc`: deletes the files of one worktree whose removal is over.
 * - `sizes`: `du -sk` of the given worktrees.
 */
export const worktreeCleanupScript = String.raw`
import os,sys,json,time,hashlib,subprocess,stat,select,fcntl,re,errno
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
def run(argv,timeout=30,keep=()):
    """keep: open files the command gets too, for a lock that lasts until it ends, also when this process is killed."""
    left=DEADLINE-time.time()
    if left<1: return None,b"",b"deadline"
    try: proc=subprocess.Popen(argv,stdin=subprocess.DEVNULL,stdout=subprocess.PIPE,stderr=subprocess.PIPE,env=ENV,pass_fds=keep)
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

def git_link(path):
    """Where a linked checkout's .git file points, as written there."""
    try:
        with open(os.path.join(path,b".git"),"rb") as handle: text=handle.read(4096)
    except OSError: return None
    return text[7:].strip() if text.startswith(b"gitdir:") else None
def admin_dir(path):
    d=git_link(path)
    return None if d is None else d if os.path.isabs(d) else os.path.join(path,d)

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

def record_id(common,path):
    """Which record of the repository the worktree has: its name and inode. Moving the worktree, another
    branch or a new commit leave it as it is, and git deletes it with the worktree."""
    d=admin_dir(path)
    if d is None or real(os.path.dirname(os.path.normpath(d)))!=real(os.path.join(common,b"worktrees")): d=record_dir(common,path)
    ino=inode(d) if d is not None else None
    return None if ino is None else {"name":u(os.path.basename(os.path.normpath(d))),"inode":str(ino)}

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
    if rc!=0 or not whole_reflog(d): return None
    return n+len(set(tagged.split())&set(seen.split()))

def whole_reflog(d):
    """Whether the log of HEAD still goes back to the repository's first day. Entries expire oldest first,
    and the first of all is the one that begins at no commit."""
    try:
        with open(os.path.join(d,b"logs",b"HEAD"),"rb") as log: return re.match(b"0+ ",log.readline()) is not None
    except OSError: return False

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

def evidence(entry,common,main,bases,all_reals,options=()):
    path=entry["path"]; branch=short_branch(entry.get("branch"))
    ev={"path":u(path),"utf8":strict(path),"head":entry.get("head"),"branch":u(branch) if branch is not None else None,
        "detached":branch is None,"locked":lock_reason(entry,common),"missing":not os.path.isdir(path),"record":record_id(common,path)}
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
    rc,o,e=git(*options,b"-C",path,b"status",b"--porcelain=v2",b"--branch",b"-z",b"--untracked-files=all",b"--ignore-submodules=none",timeout=60)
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
    stopping at mount points), ("undeletable", path) for a directory whose files only another user can
    delete (what a container wrote as root), ("unknown", None) when the walk could not finish, None otherwise. Only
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
        # One of this user's own is made writable when it comes to that.
        if entries and not os.access(d,os.W_OK|os.X_OK) and os.stat(d).st_uid!=os.geteuid(): return ("undeletable",d)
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

def changed_since(ev,expect):
    """What is not as the user confirmed it, as refuse() takes it; None when all of it is."""
    status=ev.get("status") or {}; ignored=ev.get("ignored") or {}
    if not status.get("ok"): return "changed","status"
    if status.get("covered") is not True or ignored.get("covered") is not True: return "too-many",""
    if ev.get("head")!=expect.get("head"): return "changed","head"
    if "unpushed" in expect and (ev.get("unpushed")!=expect.get("unpushed") or ev.get("landed")!=expect.get("landed")): return "changed","unpushed"
    if status.get("digest")!=expect.get("status"): return "changed","status"
    if ignored.get("digest")!=expect.get("ignored"): return "changed","ignored"
    return None

class Trash:
    """One deletion's places in the directory that removed worktrees are moved to. <id>.journal is held
    (flock) by the process at work on it, so that one left by a process that died can be told. Its first
    line says which worktree it is, by the inodes of its directory and of git's record too; a later one
    that all of it was seen, once more, to be what the user confirmed ("verified"), or that nothing may
    touch it any more ("quarantined"). pending/<id> is the worktree while it can still be put back: git's
    record follows it there, as with git worktree move, so nothing that happens in its old place matters
    any more. It is ready/<id> from the moment git is asked to drop that record."""
    def __init__(self,root,name):
        self.given=root; self.root=real(root); self.fd=None; self.facts=None; self.reason=b"moshi-cleanup:"+name
        self.journal=os.path.join(self.root,name+b".journal")
        self.pending=os.path.join(self.root,b"pending",name); self.ready=os.path.join(self.root,b"ready",name)

    def create(self,common,entry,expect):
        """Whether this deletion can use it: this user's own directories, which no one else can enter, on
        the worktree's filesystem. A relative link between it and git (worktree.useRelativePaths) leads nowhere from there."""
        path=entry["path"]; admin=record_dir(common,path); link=git_link(path)
        try:
            for d in (self.given,os.path.dirname(self.pending),os.path.dirname(self.ready)):
                try: os.mkdir(d,0o700)
                except FileExistsError: pass
                st=os.lstat(d)
                if not stat.S_ISDIR(st.st_mode) or st.st_uid!=os.getuid() or st.st_mode&0o077 or st.st_dev!=os.lstat(path).st_dev: return False
            if admin is None or link is None or not os.path.isabs(link) or not os.path.samefile(link,admin): return False
            with open(os.path.join(admin,b"gitdir"),"rb") as handle: gitdir=handle.read(4200)
            if not os.path.isabs(gitdir) or os.path.lexists(self.pending) or os.path.lexists(self.ready): return False
            facts={"common":u(common),"path":u(path),"expect":expect,"checkout":inode(path),"admin":u(admin),"record":inode(admin),"gitdir":u(gitdir)}
            fd=os.open(self.journal,os.O_RDWR|os.O_CREAT|os.O_EXCL|os.O_NOFOLLOW,0o600)
        except OSError: return False
        self.fd=fd
        try: fcntl.flock(fd,fcntl.LOCK_EX|fcntl.LOCK_NB); self.note(json.dumps(facts)); self.know(facts)
        except OSError: self.drop(); return False
        return True

    def know(self,facts):
        self.facts=facts; self.common=fsb(facts["common"]); self.path=fsb(facts["path"]); self.admin=fsb(facts["admin"])

    def take(self):
        """The journal of an earlier process: True when it is ours now, False while that one is still at work, None when there is none."""
        try: fd=os.open(self.journal,os.O_RDWR|os.O_NOFOLLOW)
        except FileNotFoundError: return None
        try: fcntl.flock(fd,fcntl.LOCK_EX|fcntl.LOCK_NB)
        except OSError: os.close(fd); return False
        # Its last holder may have been done with it, and have deleted it, just before.
        if not os.path.exists(self.journal): os.close(fd); return None
        self.fd=fd; notes=self.notes()
        if notes: self.know(json.loads(notes[0]))
        return True

    def notes(self):
        os.lseek(self.fd,0,os.SEEK_SET); data=b""
        while True:
            more=os.read(self.fd,65536)
            if not more: return data.decode("utf-8","surrogateescape").split("\n")[:-1]
            data+=more
    def note(self,line):
        os.lseek(self.fd,0,os.SEEK_END); os.write(self.fd,line.encode("ascii")+b"\n"); os.fsync(self.fd)
    def drop(self):
        os.unlink(self.journal); os.close(self.fd); self.fd=None

    def worktree(self,*args):
        """git worktree <args>: the journal stays held until git is done, whatever becomes of this process."""
        git(b"--git-dir="+self.common,b"worktree",*args,timeout=60,keep=(self.fd,))
    def locked(self):
        """Whether git's record has the lock this deletion made; None when it has none."""
        try:
            with open(os.path.join(self.admin,b"locked"),"rb") as handle: return handle.read(1000).strip()==self.reason
        except FileNotFoundError: return None
    def lock(self):
        """Keeps git's record from being dropped (git worktree prune) while there is nothing at its path. In
        that very record: git worktree lock would go by the path, and lock another worktree that has taken
        it. False when somebody else has it locked."""
        record=os.open(self.admin,os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW); new=b"locked."+os.path.basename(self.pending)
        try:
            if os.fstat(record).st_ino!=self.facts["record"]: raise OSError(errno.ENOENT,"")
            fd=os.open(new,os.O_WRONLY|os.O_CREAT|os.O_TRUNC,0o666,dir_fd=record)
            try: os.write(fd,self.reason+b"\n")
            finally: os.close(fd)
            # Whole or not at all, and never over another one.
            try: os.link(new,b"locked",src_dir_fd=record,dst_dir_fd=record)
            except FileExistsError: pass
            finally: os.unlink(new,dir_fd=record)
        finally: os.close(record)
        return self.locked() is True
    def unlock(self):
        """Takes back the lock this deletion made, and no other."""
        if self.locked(): os.unlink(os.path.join(self.admin,b"locked"))
        try: os.unlink(os.path.join(self.admin,b"locked."+os.path.basename(self.pending)))
        except FileNotFoundError: pass
        return self.locked() is None
    def recorded(self):
        """Whether git still has the record this deletion began with, and it says what this deletion left there."""
        if inode(self.admin)!=self.facts["record"]: return False
        with open(os.path.join(self.admin,b"gitdir"),"rb") as handle: return handle.read(4200) in (self.pending+b"/.git\n",fsb(self.facts["gitdir"]))
    def point(self,gitdir):
        """Has git's record say where the worktree is."""
        new=os.path.join(self.admin,b"gitdir."+os.path.basename(self.pending))
        with open(new,"wb") as handle: handle.write(gitdir); handle.flush(); os.fsync(handle.fileno())
        os.rename(new,os.path.join(self.admin,b"gitdir"))

def inode(path):
    """Which directory it is, whatever its path; None when there is none. Without its device, whose number a restart can change."""
    try: st=os.lstat(path)
    except (FileNotFoundError,NotADirectoryError): return None
    return st.st_ino if stat.S_ISDIR(st.st_mode) else None

def has_gitlinks(path):
    rc,o,e=git(b"-C",path,b"ls-files",b"--stage",b"-z",timeout=30)
    return rc!=0 or any(record.startswith(b"160000 ") for record in o.split(b"\x00"))

def trash_arg(value):
    if not isinstance(value,dict) or not isinstance(value.get("id"),str) or not re.match(r"[0-9a-f-]{36}\Z",value["id"]): return None
    root=path_arg(value.get("root"))
    return None if root is None else Trash(root,fsb(value["id"]))

def remove_by_moving(common,entry,expect,trash):
    """Removes the worktree by way of the trash. False when it cannot be moved there: it is as it was,
    for the ordinary removal. Otherwise the answer has been given."""
    global DEADLINE
    path=entry["path"]
    # It can take as long again as the looks at it so far did; some of the time is kept for the way back.
    if DEADLINE-time.time()<90 or has_submodules(path,record_dir(common,path)) or has_gitlinks(path) or not trash.create(common,entry,expect): return False
    try:
        if not trash.lock(): trash.drop(); refuse("locked"); return True
        if inode(path)!=trash.facts["checkout"] or not trash.recorded(): trash.unlock(); trash.drop(); refuse("changed","worktree"); return True
        os.rename(path,trash.pending)
    except OSError:
        if inode(trash.admin)==trash.facts["record"]: trash.unlock()
        trash.drop()
        # The ordinary removal is for the worktree the user confirmed, by what was seen of it: not for another one there by now.
        if inode(path)==trash.facts["checkout"] and inode(trash.admin)==trash.facts["record"]: return False
        refuse("changed","worktree"); return True
    stage("move")
    DEADLINE-=30
    differs=moved_differs(trash)
    DEADLINE+=30
    stage("verify")
    if differs is not None:
        if put_back(trash): refuse(*differs)
        else: quarantine(trash)
        return True
    trash.note("verified")
    if drop_record(trash): finish(common,short_branch(entry.get("branch")),entry.get("head"),req.get("deleteBranch") is True,True)
    else: quarantine(trash)
    return True

def moved_differs(trash):
    """All the looks at a worktree once more, where it is now: what was written while the first ones ran is
    found here, and a worktree that is not the one they were at. Git's record follows it first."""
    at=trash.pending; expect=trash.facts["expect"]
    try:
        link=git_link(at)
        if inode(at)!=trash.facts["checkout"] or link is None or not os.path.samefile(link,trash.admin) or not trash.recorded(): return "changed","worktree"
        trash.point(at+b"/.git\n")
        found=nested_repository(at,trash.common)
        if found is not None:
            kind,where=found
            return ("nested-unknown","") if where is None else (kind,u(trash.path+where[len(at):]))
        entries,error=list_worktrees(trash.common)
    except OSError: return "changed","worktree"
    entry=next((entry for entry in entries or [] if entry["path"]==at),None)
    if entry is None: return "changed","worktree"
    # A file watcher git asks would still be watching the old place.
    ev=evidence(entry,trash.common,None if entries[0].get("bare") else entries[0]["path"],base_refs(trash.common),[],(b"-c",b"core.fsmonitor=false"))
    differs=changed_since(ev,expect)
    if differs is not None: return differs
    if ev.get("submodules"): return "changed","submodules"
    unseen=unseen_loss(trash.common,at,expect)
    return None if unseen is None else ("changed",unseen)

def put_back(trash):
    """Back to where it was, if git still has its record and nothing has taken the place. One that is not
    the one confirmed, but was moved in its stead, goes back as it is."""
    try:
        if os.path.lexists(trash.path): return False
        if inode(trash.pending)==trash.facts["checkout"] and (not trash.recorded() or git(b"-C",trash.pending,b"rev-parse",b"--git-dir",timeout=15)[0]!=0): return False
        os.rename(trash.pending,trash.path)
    except OSError: return False
    back_in_place(trash)
    return True

def back_in_place(trash):
    # Not caught: the journal is there until all of it is done, and the next look goes on from here.
    if inode(trash.admin)==trash.facts["record"]:
        if trash.recorded(): trash.point(fsb(trash.facts["gitdir"]))
        trash.unlock()
    trash.drop()

def drop_record(trash):
    """Has git forget the worktree: by the path in the trash its record names, where there is nothing by
    then, so git has nothing to delete but the record. False when git still has it."""
    try:
        os.rename(trash.pending,trash.ready)
        if trash.recorded():
            if trash.unlock(): trash.worktree(b"remove",b"--",trash.pending)
            if inode(trash.admin)==trash.facts["record"]: return False
    except OSError: return False
    stage("gitRemove")
    return True

def quarantine(trash):
    """Leaves the worktree in the trash for good: a checkout like any other, if git still has its record, and locked."""
    trash.note("quarantined")
    if os.path.lexists(trash.ready): os.rename(trash.ready,trash.pending)
    try: trash.lock()
    except OSError: pass
    refuse("quarantined",u(trash.pending))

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
    differs=changed_since(ev,expect)
    if differs is not None: return refuse(*differs)
    if ev.get("nested"): return refuse("nested")
    stage("evidence")
    unseen=unseen_loss(common,path,expect)
    if unseen is not None: return refuse("changed",unseen)
    stage("recheck")
    trash=trash_arg(req.get("trash"))
    if trash is not None and remove_by_moving(common,entry,expect,trash): return
    args=[b"--git-dir="+common,b"worktree",b"remove"]
    if req.get("force") is True: args.append(b"--force")
    checkout=inode(path); admin=record_dir(common,path); link=git_link(path)
    rc,o,e=git(*(args+[b"--",path]),timeout=300)
    if rc!=0:
        # Git stops at the first file it cannot delete, and drops its record of the worktree all the same.
        # Without its record for another reason, the directory may be a repository of its own by now.
        another=os.path.lexists(os.path.join(path,b".git")) and git_link(path)!=link
        if admin is None or inode(admin) is not None or another: return refuse("git",oneline(e) or "git worktree remove")
        try: done=inode(path)!=checkout or delete_directory(path,checkout)
        except OSError: done=False
        if not done: return refuse("left",u(path))
    stage("gitRemove")
    return finish(common,branch,ev.get("head"),req.get("deleteBranch") is True)

def finish(common,branch,head,delete_branch,moved=False):
    result={"v":1,"ok":True,"removed":True}
    if moved: result["moved"]=True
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

def settle_trash(trash):
    """Ends what a process that died left half-way in the trash. "moved": the worktree is gone from git and
    its files wait there; None: it never got there, or is back in its place; True: the answer has been given."""
    mine=trash.take()
    if mine is None: return None
    if mine is False: out({"v":1,"ok":True,"busy":True}); return True
    if trash.facts is None: trash.drop(); return None
    # A repository that is away for now would look like one whose record of it is gone.
    entries,error=list_worktrees(trash.common)
    if entries is None: raise OSError(error)
    notes=trash.notes()
    if "quarantined" in notes: quarantine(trash); return True
    if os.path.lexists(trash.ready):
        if inode(trash.admin)!=trash.facts["record"]: return "moved"
        os.rename(trash.ready,trash.pending)
    if not os.path.lexists(trash.pending):
        # It had not been moved yet, or was back already.
        if inode(trash.path)==trash.facts["checkout"] and inode(trash.admin)==trash.facts["record"]:
            back_in_place(trash); out({"v":1,"ok":True,"removed":False,"listed":True,"restored":True}); return True
        if inode(trash.admin)==trash.facts["record"]: trash.unlock()
        trash.drop(); return None
    if "verified" in notes and moved_differs(trash) is None:
        if drop_record(trash): return "moved"
    elif put_back(trash): out({"v":1,"ok":True,"removed":False,"listed":True,"restored":True}); return True
    quarantine(trash); return True

def op_settle():
    common=path_arg(req.get("common")); path=path_arg(req.get("path")); branch=req.get("branch"); trash=trash_arg(req.get("trash"))
    if common is None or path is None: return refuse("request")
    try:
        ended=settle_trash(trash) if trash is not None else None
        if ended is True: return
        entries,error=list_worktrees(common)
        if entries is None: raise OSError(error)
    except OSError as error:
        left=[at for at in (trash.pending,trash.ready) if os.path.lexists(at)] if trash is not None else []
        return refuse("quarantined",u(left[0])) if left else refuse("git",str(error))
    here=any(entry["path"]==path for entry in entries)
    if ended is None and (here or os.path.lexists(path)): return out({"v":1,"ok":True,"removed":False,"listed":here})
    # Gone from its path only: git still has its record, so it was moved. Without one to look for, that cannot be told.
    record=req.get("record"); name=record.get("name") if isinstance(record,dict) else None
    if ended is None and (not isinstance(name,str) or "/" in name or str(inode(os.path.join(common,b"worktrees",fsb(name))))==record.get("inode")):
        return out({"v":1,"ok":True,"removed":False,"listed":False,"elsewhere":True})
    result={"v":1,"ok":True,"removed":True}
    if ended=="moved": result["moved"]=True
    if isinstance(branch,str):
        wanted=req.get("deleteBranch") is True
        gone=wanted and resolve(common,b"refs/heads/"+fsb(branch)) is None
        result["branch"]={"name":branch,"outcome":"deleted"} if gone else {"name":branch,"outcome":"kept","reason":"interrupted" if wanted else "option"}
    out(result)

def op_gc():
    """Deletes the files of a worktree that is gone from git. What is left when the time is up, or cannot
    be deleted, is there for the next run."""
    trash=trash_arg(req.get("trash"))
    if trash is None: return refuse("request")
    mine=trash.take()
    if mine is False: return out({"v":1,"ok":True,"busy":True})
    if mine is None: return refuse("gc","no journal") if os.path.lexists(trash.ready) else out({"v":1,"ok":True,"done":True})
    notes=trash.notes()
    if "verified" not in notes or "quarantined" in notes or os.path.lexists(trash.pending) or inode(trash.admin)==trash.facts["record"]: return refuse("gc","not over")
    try: os.nice(10)
    except OSError: pass
    try:
        if os.path.lexists(trash.ready) and not delete_directory(trash.ready,trash.facts["checkout"]): return out({"v":1,"ok":True,"done":False})
        trash.drop()
    except OSError as error: return refuse("gc",os.strerror(error.errno) if error.errno else str(error) or "error")
    out({"v":1,"ok":True,"done":True})

def delete_directory(path,ino):
    """Deletes a directory that is gone from git, if it is still the one of this inode; False when the time is up first."""
    if mount_in(path) is not None: raise OSError("mount")
    flags=os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW
    try: top=os.open(path,flags)
    except PermissionError:
        if inode(path)!=ino: raise
        os.chmod(path,0o700); top=os.open(path,flags)
    try:
        # By the open directory itself: whatever becomes of the path, this is the one that was checked.
        if os.fstat(top).st_ino!=ino: raise OSError("another directory")
        os.fchmod(top,0o700)
        if not empty(top): return False
    finally: os.close(top)
    if inode(path)!=ino: raise OSError("another directory")
    os.rmdir(path)
    return True

def empty(top):
    """Deletes all there is in the directory open at top; False when the time is up first. It follows no link
    and enters no other filesystem. A directory inside one of its directories is moved up into it instead of
    gone down into, so neither depth nor the length of a path is a limit, and a second run goes on where the
    first one stopped. What cannot be deleted does not keep the rest: the first error is raised at the end."""
    dev=os.fstat(top).st_dev; deleted=0; moved=0; names=0
    while True:
        before=deleted+moved; failed=None
        for name in entries_now(top):
            if time.time()>DEADLINE-5:
                if deleted+moved==0: raise OSError(errno.ETIMEDOUT,"")
                return False
            fd=None
            try:
                if not open_up(name,top,dev): os.unlink(name,dir_fd=top); deleted+=1; continue
                fd=os.open(name,os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW,dir_fd=top); stuck=None
                for child in map(os.fsencode,os.listdir(fd)):
                    try:
                        try: os.unlink(child,dir_fd=fd); deleted+=1
                        except (IsADirectoryError,PermissionError):
                            if not open_up(child,fd,dev): raise
                            names+=1; os.rename(child,b".gc-%d-%d-%d" % (START*1000,os.getpid(),names),src_dir_fd=fd,dst_dir_fd=top); moved+=1
                    except OSError as error: stuck=stuck or error
                if stuck is not None: raise stuck
                os.rmdir(name,dir_fd=top); deleted+=1
            except OSError as error: failed=failed or error
            finally:
                if fd is not None: os.close(fd)
        if failed is None and not entries_now(top): return True
        if deleted+moved==before: raise failed or OSError(errno.ENOTEMPTY,"")

def entries_now(top):
    """Listed by a handle of its own: on Btrfs one that is open already may not show what was moved in since."""
    fd=os.open(b".",os.O_RDONLY|os.O_DIRECTORY,dir_fd=top)
    try: return [os.fsencode(name) for name in os.listdir(fd)]
    finally: os.close(fd)

def open_up(name,at,dev):
    """Whether the entry is a directory; one of this filesystem is made writable, or nothing in it could be deleted."""
    st=os.stat(name,dir_fd=at,follow_symlinks=False)
    if not stat.S_ISDIR(st.st_mode): return False
    if st.st_dev!=dev: raise OSError(errno.EXDEV,"")
    if st.st_mode&0o700!=0o700: os.chmod(name,0o700,dir_fd=at)
    return True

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
elif op=="gc": op_gc()
elif op=="sizes": op_sizes()
else: out({"v":1,"error":"request"})
`;
