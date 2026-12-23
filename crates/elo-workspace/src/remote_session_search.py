# The remote session search protocol from src/main/session-search/session-search-script.ts.
# What is indexed and how a query is answered follow Orca's agent session search
# (https://github.com/stablyai/orca, src/main/ai-vault-search and src/main/ai-vault/scanners):
# user and assistant text only (tool calls and their output are not indexed), Claude Code's own
# bookkeeping turns and Codex's injected context left out, Codex worker threads skipped, the title
# as the Agent named the conversation or else its first real prompt, every term in one message
# before any of them (in between, this one also tries every term anywhere in the conversation),
# user text weighted above the Agent's, and a slight preference for shorter conversations. Unlike Orca's (unicode61) index this one uses
# SQLite's trigram tokenizer, so Chinese is found by any part of a sentence.
# 
# MIT License
# 
# Copyright (c) 2026 Lovecast Inc.
# 
# Permission is hereby granted, free of charge, to any person obtaining a copy
# of this software and associated documentation files (the "Software"), to deal
# in the Software without restriction, including without limitation the rights
# to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
# copies of the Software, and to permit persons to whom the Software is
# furnished to do so, subject to the following conditions:
# 
# The above copyright notice and this permission notice shall be included in all
# copies or substantial portions of the Software.
# 
# THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
# IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
# FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
# AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
# LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
# OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
# SOFTWARE.
#  

import os,sys,json,time,re,math,stat,hashlib,html,ntpath,posixpath
START=time.time()
V=1
def out(value):
    sys.stdout.buffer.write(json.dumps(value,separators=(",",":"),ensure_ascii=True).encode("ascii")+b"\n"); sys.stdout.flush()
def finish(value):
    out(value); sys.exit(0)
try: req=json.loads(sys.stdin.buffer.read(65536).decode("utf-8","replace"))
except ValueError: req=None
if not isinstance(req,dict) or req.get("v")!=V or req.get("op") not in ("search","index","status","clear","context"): finish({"v":V,"error":"request"})
OP=req["op"]
def number(v,default,low,high):
    return min(max(v,low),high) if isinstance(v,(int,float)) and not isinstance(v,bool) and math.isfinite(v) else default
home=os.path.expanduser("~")
where=req.get("dir")
if where is None: DIR=os.path.join(home,".moshi","search")
elif isinstance(where,str) and where.startswith("/") and "\x00" not in where and len(where)<4096: DIR=where
else: finish({"v":V,"error":"request"})
DB=os.path.join(DIR,"index.sqlite")
OWN=("index.sqlite","index.sqlite-wal","index.sqlite-shm","index.sqlite-journal","index.lock")

CLEAR_WAIT=number(req.get("wait"),25,0,60)
if OP=="clear":
    # Only the files this script makes, then the directory if nothing else is in it.
    try: info=os.lstat(DIR)
    except FileNotFoundError: finish({"v":V,"op":"clear","existed":False,"removed":True})
    except OSError: finish({"v":V,"error":"clear"})
    if not stat.S_ISDIR(info.st_mode): finish({"v":V,"error":"clear"})
    # A pass writing (another Moshi on this host shares the index) finishes first: a round is at
    # most 20 seconds. Still writing after that, nothing is deleted and the Mac says so.
    try:
        import fcntl
        held=os.open(os.path.join(DIR,"index.lock"),os.O_RDWR|os.O_NOFOLLOW)
        until=time.time()+CLEAR_WAIT
        while True:
            try:
                fcntl.flock(held,fcntl.LOCK_EX|fcntl.LOCK_NB); break
            except BlockingIOError:
                if time.time()>until: finish({"v":V,"error":"busy"})
                time.sleep(0.2)
    except (ImportError,OSError): pass
    for name in OWN:
        try: os.unlink(os.path.join(DIR,name))
        except FileNotFoundError: pass
        except OSError: finish({"v":V,"error":"clear"})
    try:
        os.rmdir(DIR); removed=True
    except OSError: removed=False
    finish({"v":V,"op":"clear","existed":True,"removed":removed})

try: import sqlite3
except ImportError: finish({"v":V,"error":"no-sqlite"})
# The index holds conversation text: only this user may read what it writes.
os.umask(0o077)

SECONDS=number(req.get("seconds"),3,0,120)
QUERY_SECONDS=number(req.get("querySeconds"),8,1,30)
LIMIT=int(number(req.get("limit"),50,1,100))
AGENTS=[a for a in ("claude","codex") if a in (req.get("agents") if isinstance(req.get("agents"),list) else ["claude","codex"])]
SORT="newest" if req.get("sort")=="newest" else "relevance"
QUERY=req.get("query") if isinstance(req.get("query"),str) else ""
QUERY=QUERY[:512].encode("utf-8","replace").decode("utf-8")
# Off only in tests, to read the index as a host whose SQLite has no trigram tokenizer does.
FTS_ALLOWED=req.get("fts") is not False
# Bumped when what is stored changes (titles, ids): every index is read again from the records.
SCHEMA="3"
LINE_LIMIT=16777216
BULKY=262144
MESSAGE_LIMIT=10000
# Orca's title length: one short line in a list.
TITLE_LIMIT=96
FLUSH_MESSAGES=400
FLUSH_BYTES=8388608
MAX_FILES=200000
# Lower only in tests, to see which conversations a cut keeps.
SESSION_CANDIDATES=int(number(req.get("candidates"),2000,1,2000))
ROW_CANDIDATES=100000
QUERY_LIMIT=512
MAX_TERMS=12
SNIPPET_BEFORE=48
SNIPPET_LENGTH=200
# An id follows "--resume" / "resume" on a command line: it never starts with "-".
SID=re.compile(r"[A-Za-z0-9][A-Za-z0-9_-]{7,159}")
# A Codex rollout is named for its thread; a reverted thread's newer rollout adds "_<rollout id>" after it.
UUID_NAME=re.compile(r"-([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})(?:_[0-9a-fA-F-]{36})?\.jsonl$")
STAMP=re.compile(r"^([0-9]{4})-([0-9]{2})-([0-9]{2})T([0-9]{2}):([0-9]{2}):([0-9]{2})(?:\.[0-9]+)?(Z|[+-][0-9]{2}:?[0-9]{2})?$")
HARNESS_TAGS=set("agent-message bash-input bash-stderr bash-stdout command-args command-message command-name cross-session-message fork-boilerplate local-command-caveat local-command-stderr local-command-stdout mcp-polling-update mcp-resource-update system-reminder task-notification teammate-message user-memory-input user-prompt-submit-hook".split())
HARNESS_PREFIXES=("<channel source=","[request interrupted","a message arrived from ","another claude session sent a message","no response requested.","caveat: the messages below were generated by the user while running local commands","this session is being continued from a previous conversation")
LEADING_TAG=re.compile(r"^<([a-z][a-z0-9-]*)(?:[\s>]|$)")
CODEX_INJECTED=re.compile(r"^\s*(?:<environment_context>|<user_instructions>|<permissions instructions>|# AGENTS\.md instructions for )")
# A Codex turn that is one element named in snake_case and nothing else (<turn_aborted>,
# <user_shell_command>, <external_codex_apps_open_page>, ...) is Codex's machinery as a rule: it is
# kept searchable (the user may have sent it) but never names the conversation.
WRAPPER=re.compile(r"^\s*<([a-z][a-z0-9]*(?:_[a-z0-9]+)+)(?:\s[^>]*)?>(?:(?!</\1\s*>).)*</\1\s*>\s*$",re.S)
# Context the Agent attaches to a user's turn (Claude Code's system reminders, Codex's internal
# context), which Orca reads past: taken out of what is indexed, and out of titles, where one never
# closed hides the rest as well.
HIDDEN_NAMES=r"(system-reminder|codex_internal_context|goal_context|current_datetime)"
HIDDEN_CLOSED=re.compile(r"<"+HIDDEN_NAMES+r"\b[^>]*>.*?</\1\s*>",re.S|re.I)
HIDDEN_BLOCK=re.compile(r"<"+HIDDEN_NAMES+r"\b[^>]*>(?:.*?</\1\s*>|.*$)",re.S|re.I)
# How far into one part of a turn hidden context is looked for (Orca's scan limit).
HIDDEN_SCAN=262144
# Orca's openings of context that never name a conversation.
UNTITLED=re.compile(r"^\s*(?:# AGENTS\.md instructions\b|<INSTRUCTIONS>)",re.I)
# (\x60 is the backtick, written so this script can sit in a JavaScript template string.)
FENCE=re.compile(r"^[ \t]*(?:\x60{3,}|~{3,})[^\n]*$",re.M)
# Markdown's backslash escapes, as pasted rich text brings them (spill\_ , a "\" line break).
MARKDOWN_ESCAPE=re.compile(r"\\([\\\x60*_{}\[\]()#+\-.!|~<>&]|\s)")

import calendar
def stamp(v):
    m=STAMP.match(v) if isinstance(v,str) else None
    if not m: return None
    y,mo,d,h,mi,s=(int(x) for x in m.groups()[:6])
    if y<1970 or mo<1 or mo>12: return None
    at=calendar.timegm((y,mo,1,0,0,0))+((d-1)*24+h)*3600+mi*60+s
    zone=m.group(7)
    if zone and zone!="Z":
        digits=zone[1:].replace(":","")
        at-=(1 if zone[0]=="+" else -1)*(int(digits[:2])*3600+int(digits[2:])*60)
    return at
def no_constants(name): raise ValueError(name)
def parse(line):
    try: v=json.loads(line.decode("utf-8","replace"),parse_constant=no_constants)
    except (ValueError,RecursionError): return None
    return v if isinstance(v,dict) else None
def safe(text):
    # Lone surrogates (half an escaped emoji) cannot be stored as UTF-8.
    return text.encode("utf-8","replace").decode("utf-8")
def clean(text):
    return safe(text.strip()[:MESSAGE_LIMIT])
def names_conversation(text,agent):
    """Whether a real prompt: not an opening Orca keeps out of titles, nor Codex's wrapper turns."""
    return not UNTITLED.match(text) and not (agent=="codex" and WRAPPER.match(text))

def title(v):
    """One short line: hidden context, code fences, HTML entities and Markdown escapes out, spaces
    collapsed, at most TITLE_LIMIT characters."""
    if not isinstance(v,str): return None
    v=HIDDEN_BLOCK.sub(" ",v[:16*TITLE_LIMIT])
    v=html.unescape(FENCE.sub(" ",v))
    v=" ".join(MARKDOWN_ESCAPE.sub(lambda m: " " if m.group(1).isspace() else m.group(1),v).split())
    if len(v)>TITLE_LIMIT: v=v[:TITLE_LIMIT-1].rstrip()+"\u2026"
    return safe(v) or None
def unhidden(text):
    return HIDDEN_CLOSED.sub(" ",text[:HIDDEN_SCAN]) if "<" in text else text

def content_text(content,kinds,user=False):
    """A turn's text. In a user's turn the context the Agent attached goes first, part by part, so
    a long reminder never takes the room of what the user wrote after it."""
    if isinstance(content,str): return unhidden(content) if user else content
    if not isinstance(content,list): return ""
    parts=[]; total=0
    for block in content:
        if isinstance(block,dict) and block.get("type") in kinds and isinstance(block.get("text"),str):
            text=unhidden(block["text"]) if user else block["text"]
            if not text.strip(): continue
            parts.append(text); total+=len(text)
            if total>MESSAGE_LIMIT: break
    return "\n".join(parts)
def harness(text):
    head=text.lstrip(" \t\r\n\f")[:256].lower()
    m=LEADING_TAG.match(head)
    return bool(m and m.group(1) in HARNESS_TAGS) or head.startswith(HARNESS_PREFIXES)
def seen_at(ctx,v):
    at=stamp(v)
    if at is None: return None
    if not isinstance(ctx.get("first"),int) or at<ctx["first"]: ctx["first"]=at
    if not isinstance(ctx.get("last"),int) or at>ctx["last"]: ctx["last"]=at
    return at

def daily_scratch(cwd):
    if not isinstance(cwd,str) or not cwd: return False
    if re.match(r"^(?:[A-Za-z]:[\\/]|\\\\)",cwd):
        cwd=ntpath.normcase(ntpath.normpath(cwd)).replace("\\","/")
    else:
        cwd=posixpath.normpath(cwd)
    parts=cwd.split("/")
    return any(parent=="daily-chats" and child=="scratch" for parent,child in zip(parts,parts[1:]))

def record_cwd(ctx,cwd,keep=True):
    if isinstance(cwd,str) and cwd:
        if daily_scratch(cwd): ctx["skip"]=1
        elif keep: ctx["cwd"]=safe(cwd[:1024])

def claude_line(line,ctx,pending):
    if b'"user"' not in line and b'"assistant"' not in line and b'-title"' not in line and b'"cwd"' not in line: return
    # A huge record without a text block is a tool call, a tool's output or an image: not indexed.
    if len(line)>BULKY and b'"type":"text"' not in line and b'"type": "text"' not in line: return
    v=parse(line)
    if v is None: return
    if v.get("isSidechain") is True: return
    kind=v.get("type")
    record_cwd(ctx,v.get("cwd"),kind in ("user","assistant"))
    if ctx.get("skip"): return
    if kind=="custom-title":
        named=title(v.get("customTitle"))
        if named: ctx["ct"]=named
        return
    if kind=="ai-title":
        named=title(v.get("aiTitle"))
        if named: ctx["at"]=named
        return
    if kind not in ("user","assistant"): return
    at=seen_at(ctx,v.get("timestamp"))
    message=v.get("message")
    if not isinstance(message,dict): return
    text=clean(content_text(message.get("content"),("text",),kind=="user"))
    if not text: return
    if kind=="user":
        # Claude Code's own bookkeeping (command caveats, reminders, hook context) is not what the user said.
        if v.get("isMeta") is True or harness(text):
            if "mt" not in ctx and names_conversation(text,"claude"): ctx["mt"]=title(text)
            return
        if "ut" not in ctx and names_conversation(text,"claude"): ctx["ut"]=title(text)
    pending.append((kind,at,text))

def codex_non_user(p):
    source=p.get("thread_source") if isinstance(p.get("thread_source"),str) else p.get("threadSource")
    source=source.strip().lower() if isinstance(source,str) else ""
    if source=="user": return False
    tag=p.get("source")
    if isinstance(tag,dict) and len(tag)==1: tag=list(tag.keys())[0]
    if isinstance(tag,str) and tag.strip() in ("subagent","internal"): return True
    return source in ("subagent","guardian_review","memory_consolidation")

def codex_line(line,ctx,pending):
    if b'"response_item"' not in line and b'"session_meta"' not in line and b'"turn_context"' not in line: return
    if len(line)>BULKY and b'"session_meta"' not in line and b'"message"' not in line: return
    v=parse(line)
    if v is None: return
    kind=v.get("type"); p=v.get("payload")
    if not isinstance(p,dict): return
    if kind=="session_meta":
        # A fork copies its parent's metadata later on: the first one is this thread's.
        if ctx.get("meta"): return
        ctx["meta"]=1
        if codex_non_user(p):
            ctx["skip"]=1; return
        seen_at(ctx,v.get("timestamp"))
        if isinstance(p.get("id"),str) and SID.fullmatch(p["id"]): ctx["sid"]=p["id"]
        record_cwd(ctx,p.get("cwd"))
        named=title(p.get("title")) or title(p.get("thread_name")) or title(p.get("threadName"))
        if named: ctx["ct"]=named
        return
    if kind=="turn_context":
        record_cwd(ctx,p.get("cwd"))
        return
    if kind!="response_item" or p.get("type")!="message" or p.get("role") not in ("user","assistant"): return
    at=seen_at(ctx,v.get("timestamp"))
    role=p["role"]
    text=clean(content_text(p.get("content"),("input_text","output_text","text"),role=="user"))
    if not text: return
    if role=="user":
        # What Codex records as the user's but the user never typed: its context and instructions.
        if CODEX_INJECTED.match(text): return
        if "ut" not in ctx and names_conversation(text,"codex"): ctx["ut"]=title(text)
    pending.append((role,at,text))

def session_title(ctx):
    return ctx.get("ct") or ctx.get("at") or ctx.get("ut") or ctx.get("mt") or ""

def read_at(f,pos,n):
    f.seek(pos); return f.read(n)
def evidence(f,offset):
    h=hashlib.sha1(); h.update(read_at(f,0,min(offset,1024)))
    start=max(0,offset-256); h.update(read_at(f,start,offset-start))
    return h.hexdigest()[:16]

class UnsafeDirectory(Exception): pass

def own_directory():
    """The index directory and its files as this script made them: a symlink in their place would
    send what it writes elsewhere, so the index is not used then."""
    try:
        if not stat.S_ISDIR(os.lstat(DIR).st_mode): return False
    except OSError: return False
    for name in OWN:
        try:
            if stat.S_ISLNK(os.lstat(os.path.join(DIR,name)).st_mode): return False
        except FileNotFoundError: pass
        except OSError: return False
    return True

class Index:
    def __init__(self,create):
        self.conn=None; self.fts=False
        if create:
            os.makedirs(DIR,mode=0o700,exist_ok=True)
        elif not os.path.isfile(DB):
            return
        if not own_directory(): raise UnsafeDirectory()
        try:
            self.open()
        except sqlite3.DatabaseError:
            if not create: raise
            # The index is a copy that can be rebuilt: a damaged one starts over.
            self.close()
            for name in OWN[:4]:
                try: os.unlink(os.path.join(DIR,name))
                except OSError: pass
            self.open()
    def open(self):
        conn=self.conn=sqlite3.connect(DB,timeout=10,isolation_level=None)
        try: conn.execute("PRAGMA journal_mode=WAL").fetchone()
        except sqlite3.DatabaseError as error:
            if "malformed" in str(error) or "not a database" in str(error): raise
        conn.execute("PRAGMA synchronous=NORMAL")
        conn.execute("BEGIN IMMEDIATE")
        try:
            conn.execute("CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, value TEXT NOT NULL)")
            row=conn.execute("SELECT value FROM meta WHERE key='schema'").fetchone()
            if row is None or row[0]!=SCHEMA:
                for name in ("messages_fts","messages","sessions","files"): conn.execute("DROP TABLE IF EXISTS "+name)
                conn.execute("DELETE FROM meta")
                conn.execute("INSERT INTO meta(key,value) VALUES('schema',?)",(SCHEMA,))
            conn.execute("CREATE TABLE IF NOT EXISTS files(path TEXT PRIMARY KEY, agent TEXT NOT NULL, ident TEXT, size INTEGER, mtime INTEGER, off INTEGER NOT NULL DEFAULT 0, ev TEXT, session INTEGER, ctx TEXT, skip INTEGER NOT NULL DEFAULT 0, done INTEGER NOT NULL DEFAULT 0)")
            conn.execute("CREATE TABLE IF NOT EXISTS sessions(id INTEGER PRIMARY KEY AUTOINCREMENT, agent TEXT NOT NULL, sid TEXT NOT NULL, path TEXT NOT NULL, title TEXT NOT NULL DEFAULT '', cwd TEXT, created INTEGER, updated INTEGER, msgs INTEGER NOT NULL DEFAULT 0)")
            conn.execute("CREATE INDEX IF NOT EXISTS sessions_updated ON sessions(updated)")
            conn.execute("CREATE INDEX IF NOT EXISTS sessions_agent_sid_updated ON sessions(agent, sid, updated DESC, id DESC)")
            conn.execute("CREATE TABLE IF NOT EXISTS messages(id INTEGER PRIMARY KEY, session INTEGER NOT NULL, role TEXT NOT NULL, ts INTEGER, text TEXT NOT NULL)")
            conn.execute("CREATE INDEX IF NOT EXISTS messages_session ON messages(session)")
            had=conn.execute("SELECT 1 FROM sqlite_master WHERE name='messages_fts'").fetchone() is not None
            if not FTS_ALLOWED:
                if had: conn.execute("DROP TABLE messages_fts")
                conn.execute("COMMIT"); return
            try:
                # Trigram (SQLite 3.34+) indexes every three characters, so Chinese, which has no spaces
                # between words, is found by any part of it. Without it the text is searched with LIKE.
                conn.execute("CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(text, content='messages', content_rowid='id', tokenize='trigram')")
                self.fts=True
                if not had and conn.execute("SELECT 1 FROM messages LIMIT 1").fetchone():
                    conn.execute("INSERT INTO messages_fts(messages_fts) VALUES('rebuild')")
            except sqlite3.OperationalError:
                self.fts=False
            conn.execute("COMMIT")
        except BaseException:
            conn.execute("ROLLBACK"); raise
    def close(self):
        if self.conn is not None:
            try: self.conn.close()
            except sqlite3.Error: pass
            self.conn=None
    def meta(self):
        return dict(self.conn.execute("SELECT key,value FROM meta").fetchall())
    def set_meta(self,values):
        self.conn.executemany("INSERT OR REPLACE INTO meta(key,value) VALUES(?,?)",[(k,str(v)) for k,v in values.items()])
    def status(self):
        conn=self.conn; meta=self.meta()
        size=0
        for name in OWN[:3]:
            try: size+=os.path.getsize(os.path.join(DIR,name))
            except OSError: pass
        return {"built":True,"mode":"trigram" if self.fts else "like",
                "sessions":conn.execute("SELECT COUNT(*) FROM sessions WHERE msgs>0").fetchone()[0],
                "messages":conn.execute("SELECT COUNT(*) FROM messages").fetchone()[0],
                "files":conn.execute("SELECT COUNT(*) FROM files").fetchone()[0],
                "due":int(meta.get("due") or 0),"lastPass":int(meta.get("last_pass") or 0),
                "partial":meta.get("partial")=="1","bytes":size,"sqlite":sqlite3.sqlite_version}
    def drop_session(self,row_id):
        if self.fts:
            self.conn.execute("INSERT INTO messages_fts(messages_fts,rowid,text) SELECT 'delete',id,text FROM messages WHERE session=?",(row_id,))
        self.conn.execute("DELETE FROM messages WHERE session=?",(row_id,))
        self.conn.execute("DELETE FROM sessions WHERE id=?",(row_id,))
    def forget(self,path,row_id):
        conn=self.conn
        conn.execute("BEGIN IMMEDIATE")
        try:
            if row_id: self.drop_session(row_id)
            conn.execute("DELETE FROM files WHERE path=?",(path,))
            conn.execute("COMMIT")
        except BaseException:
            conn.execute("ROLLBACK"); raise

def roots():
    claude=os.environ.get("CLAUDE_CONFIG_DIR") or os.path.join(home,".claude")
    codex=os.environ.get("CODEX_HOME") or os.path.join(home,".codex")
    # Claude Code keeps a conversation as <projects>/<project>/<id>.jsonl; deeper files are its
    # subagents', which are not conversations of their own.
    return [("claude",os.path.join(claude,"projects"),1),("codex",os.path.join(codex,"sessions"),6),("codex",os.path.join(codex,"archived_sessions"),6)]

def file_key(path):
    # The index names a file in UTF-8. Python 3.6 under the C locale reads a non-ASCII name with
    # surrogate escapes, which UTF-8 cannot hold: such a file is named with its odd bytes written
    # out (\\xff, so two names never meet) and still opened by its own name.
    return os.fsencode(path).decode("utf-8","backslashreplace")

def walk(deadline):
    """Every conversation file: {index key: (agent, path)}, and whether every directory was listed."""
    found={}; complete=True
    for agent,root,depth in roots():
        stack=[(root,0)]
        while stack:
            directory,level=stack.pop()
            try: it=os.scandir(directory)
            except (FileNotFoundError,NotADirectoryError): continue
            except OSError:
                # Not listed (permissions, I/O): nothing under it may be called gone this time.
                complete=False; continue
            try:
                for e in it:
                    # Checked per entry: one flat directory may hold more files than are ever taken.
                    if len(found)>=MAX_FILES or time.time()>deadline: return found,False
                    try:
                        if e.is_dir(follow_symlinks=False):
                            if level<depth: stack.append((e.path,level+1))
                        elif e.name.endswith(".jsonl") and (agent!="claude" or level==1) and e.is_file(follow_symlinks=False):
                            if len(e.path)<=4096: found[file_key(e.path)]=(agent,e.path)
                    except OSError: pass
            finally: it.close()
    return found,complete

def index_file(index,key,path,agent,row,deadline):
    """Reads one file into the index: key names it there, path opens it."""
    conn=index.conn
    with open(path,"rb") as f:
        info=os.fstat(f.fileno())
        if not stat.S_ISREG(info.st_mode): return True
        ident="%d:%d"%(info.st_dev,info.st_ino); size=info.st_size
        # The later of mtime and ctime: a rewrite that restores the mtime still changes the ctime.
        mtime=max(info.st_mtime_ns,info.st_ctime_ns)//1000000
        offset=0; ctx={}; session=None
        if row is not None:
            unchanged=row[2]==ident and row[3]==size and row[4]==mtime
            # Went on from where the last read stopped only where the file is as left or has grown;
            # a file changed without growing was rewritten and is read again from the start.
            if row[2]==ident and isinstance(row[5],int) and 0<=row[5]<=size and (unchanged or (isinstance(row[3],int) and size>row[3])) and evidence(f,row[5])==row[6]:
                offset=row[5]; session=row[7]
                try: ctx=json.loads(row[8] or "{}")
                except ValueError: ctx={}
                if not isinstance(ctx,dict): offset=0; ctx={}; session=None
            if offset==0 and (row[7] or row[5]):
                index.forget(key,row[7]); session=None; ctx={}
        name=os.path.basename(path)
        if agent=="claude":
            # The file is named by the id "claude --resume" takes.
            ctx.setdefault("sid",safe(name[:-6]))
        else:
            m=UUID_NAME.search(name)
            ctx.setdefault("sid",m.group(1) if m else safe(name[:-6]))
        consume=claude_line if agent=="claude" else codex_line
        pending=[]; pos=offset; read=0; complete=False
        f.seek(offset)
        while True:
            if pos>=size: complete=True; break
            if time.time()>deadline: break
            line=f.readline(LINE_LIMIT)
            if not line or pos+len(line)>size: complete=True; break
            if not line.endswith(b"\n"):
                # The Agent may be writing the last line: only whole lines are read.
                if len(line)<LINE_LIMIT: complete=True; break
                # A line longer than the limit (tool output) is passed over unread.
                length=len(line); ended=False
                while time.time()<=deadline:
                    more=f.readline(LINE_LIMIT)
                    if not more: break
                    length+=len(more)
                    if more.endswith(b"\n"): ended=True; break
                if not ended:
                    if time.time()>deadline: break
                    complete=True; break
                if pos+length>size: complete=True; break
                pos+=length; continue
            pos+=len(line); read+=len(line)
            if ctx.get("skip")!=1: consume(line,ctx,pending)
            if len(pending)>=FLUSH_MESSAGES or read>=FLUSH_BYTES:
                session=flush(index,f,key,agent,ident,size,mtime,pos,ctx,pending,session,False)
                pending=[]; read=0
        flush(index,f,key,agent,ident,size,mtime,pos,ctx,pending,session,complete)
        return complete

def flush(index,f,path,agent,ident,size,mtime,pos,ctx,pending,session,complete):
    conn=index.conn
    ev=evidence(f,pos)
    conn.execute("BEGIN IMMEDIATE")
    try:
        if ctx.get("skip")==1:
            if session: index.drop_session(session)
            session=None; pending=[]
        if session is None and pending:
            session=conn.execute("INSERT INTO sessions(agent,sid,path) VALUES(?,?,?)",(agent,ctx["sid"],path)).lastrowid
        if pending:
            base=conn.execute("SELECT COALESCE(MAX(id),0) FROM messages").fetchone()[0]
            rows=[(base+n+1,session,role,at,text) for n,(role,at,text) in enumerate(pending)]
            conn.executemany("INSERT INTO messages(id,session,role,ts,text) VALUES(?,?,?,?,?)",rows)
            if index.fts: conn.executemany("INSERT INTO messages_fts(rowid,text) VALUES(?,?)",[(r[0],r[4]) for r in rows])
        if session:
            updated=ctx.get("last") if isinstance(ctx.get("last"),int) else mtime//1000
            created=ctx.get("first") if isinstance(ctx.get("first"),int) else updated
            conn.execute("UPDATE sessions SET sid=?,title=?,cwd=?,created=?,updated=?,msgs=msgs+? WHERE id=?",
                         (ctx["sid"],session_title(ctx),ctx.get("cwd"),created,updated,len(pending),session))
        conn.execute("INSERT OR REPLACE INTO files(path,agent,ident,size,mtime,off,ev,session,ctx,skip,done) VALUES(?,?,?,?,?,?,?,?,?,?,?)",
                     (path,agent,ident,size,mtime,pos,ev,session,json.dumps(ctx,ensure_ascii=False),1 if ctx.get("skip")==1 else 0,1 if complete else 0))
        conn.execute("COMMIT")
    except BaseException:
        conn.execute("ROLLBACK"); raise
    return session

def index_pass(index,budget):
    """Brings the index up to the Agents' records, newest files first, until the budget is spent."""
    deadline=time.time()+budget
    result={"locked":False,"left":0,"failed":0,"walked":True}
    lock=None
    try:
        import fcntl
        lock=os.open(os.path.join(DIR,"index.lock"),os.O_RDWR|os.O_CREAT|os.O_NOFOLLOW,0o600)
        fcntl.flock(lock,fcntl.LOCK_EX|fcntl.LOCK_NB)
    except BlockingIOError:
        # Another pass (another search, the background refresh, another Moshi) is writing.
        os.close(lock); result["locked"]=True; return result
    except (ImportError,OSError):
        # No locking here (some network file systems): SQLite still keeps writes apart.
        pass
    try:
        found,walked=walk(deadline)
        result["walked"]=walked
        rows={}
        for row in index.conn.execute("SELECT path,agent,ident,size,mtime,off,ev,session,ctx,skip,done FROM files"):
            rows[row[0]]=row
        due=[]; unexamined=0
        listed=list(found.items())
        for k,(key,(agent,path)) in enumerate(listed):
            if time.time()>deadline:
                # Not looked at before the deadline: owed, as far as anyone can tell.
                unexamined=len(listed)-k; break
            try: info=os.stat(path)
            except OSError: continue
            row=rows.get(key)
            mtime=max(info.st_mtime_ns,info.st_ctime_ns)//1000000
            if row is not None and row[2]=="%d:%d"%(info.st_dev,info.st_ino) and row[3]==info.st_size and row[4]==mtime and row[10]==1: continue
            due.append((mtime,key,path,agent))
        due.sort(reverse=True)
        for n,(mtime,key,path,agent) in enumerate(due):
            if time.time()>deadline:
                result["left"]=len(due)-n; break
            try: complete=index_file(index,key,path,agent,rows.get(key),deadline)
            except (OSError,ValueError,UnicodeError):
                result["failed"]+=1; continue
            if not complete and time.time()>deadline:
                result["left"]=len(due)-n; break
        result["left"]+=unexamined
        if walked:
            for key,row in rows.items():
                if key not in found: index.forget(key,row[7])
        index.set_meta({"due":result["left"],"last_pass":int(time.time()),"partial":1 if (result["left"] or not walked) else 0})
    finally:
        if lock is not None: os.close(lock)
    return result

def lowered(text):
    # Lower case without changing the length, so a position found in it is one in the text.
    return "".join(c.lower() if len(c.lower())==1 else c for c in text)

def query_terms(query):
    """Words separated by spaces; a quoted part is one term, spaces and all."""
    query=query[:QUERY_LIMIT]
    terms=[]; i=0
    while i<len(query):
        c=query[i]
        if c.isspace(): i+=1; continue
        if c in "\"'":
            close=query.find(c,i+1)
            if close!=-1:
                term=" ".join(query[i+1:close].split()); i=close+1
                if term: terms.append(term)
                continue
        j=i
        while j<len(query) and not query[j].isspace(): j+=1
        terms.append(query[i:j]); i=j
    unique=[]; seen=set()
    for term in terms:
        key=lowered(term)
        if key not in seen: seen.add(key); unique.append(term)
    return unique[:MAX_TERMS]

def fts_phrase(term):
    # Quoted, so nothing typed is read as FTS syntax (AND, NEAR, *, column filters).
    return '"'+term.replace('"','""')+'"'
def like_pattern(term):
    return "%"+term.replace("\\","\\\\").replace("%","\\%").replace("_","\\_")+"%"

def snippet(text,terms):
    flat=" ".join(text.split()); low=lowered(flat)
    needles=sorted(set(lowered(t) for t in terms if t),key=len,reverse=True)
    first=None
    for needle in needles:
        at=low.find(needle)
        if at!=-1 and (first is None or at<first): first=at
    start=0 if first is None or first<=SNIPPET_BEFORE else first-SNIPPET_BEFORE
    if start>0:
        # Begin at a word where there are words (not inside Chinese, which has no spaces).
        space=flat.find(" ",start,start+24)
        if space!=-1 and space<first: start=space+1
    end=min(len(flat),start+SNIPPET_LENGTH)
    window=flat[start:end]; lw=low[start:end]
    spans=[]
    for needle in needles:
        at=lw.find(needle)
        while at!=-1 and len(spans)<24:
            if not any(a<at+len(needle) and at<b for a,b in spans): spans.append((at,at+len(needle)))
            at=lw.find(needle,at+len(needle))
    spans.sort()
    parts=[]; at=0
    if start>0: parts.append(["…",0])
    for a,b in spans:
        if a>at: parts.append([window[at:a],0])
        parts.append([window[a:b],1]); at=b
    if at<len(window): parts.append([window[at:],0])
    if end<len(flat): parts.append(["…",0])
    return parts

def message_anchor(conn,session,mid,role,ts,text):
    ordinal=conn.execute("SELECT count(*) FROM messages WHERE session=? AND id<?",(session,mid)).fetchone()[0]
    # The same ordinal still identifies repeated, byte-identical messages after a rebuild. A
    # changed record at that position must never take a user to some unrelated message.
    return str(ordinal)+":"+message_digest(role,ts,text)

def message_digest(role,ts,text):
    return hashlib.sha256(json.dumps([role,ts,text],ensure_ascii=True,separators=(",",":")).encode("ascii")).hexdigest()[:16]

def match_context(conn,params,terms):
    if not isinstance(params,dict) or not terms: return None
    anchor=params.get("anchor","")
    if not isinstance(anchor,str) or not re.fullmatch(r"[0-9]{1,12}:[a-f0-9]{16}",anchor): return None
    ordinal,digest=anchor.split(":")
    # A Codex record may have moved into archived_sessions since the search. Prefer the file
    # the result named, then verify the same conversation and message in its other copies.
    sessions=conn.execute("SELECT id,cwd FROM sessions WHERE agent=? AND sid=? ORDER BY (path=?) DESC,updated DESC,id DESC",
                          (params.get("agent"),params.get("sessionId"),params.get("path")))
    for session,cwd in sessions:
        if daily_scratch(cwd): continue
        row=conn.execute("SELECT id,role,ts,text FROM messages WHERE session=? ORDER BY id LIMIT 1 OFFSET ?",(session,int(ordinal))).fetchone()
        if row and message_digest(*row[1:])==digest: break
    else: return None
    mid=row[0]
    before=conn.execute("SELECT id,role,ts,text FROM messages WHERE session=? AND id<? ORDER BY id DESC LIMIT 1",(session,mid)).fetchone()
    after=conn.execute("SELECT id,role,ts,text FROM messages WHERE session=? AND id>? ORDER BY id LIMIT 1",(session,mid)).fetchone()
    window=[r for r in (before,row,after) if r]
    result={"focus":1 if before else 0,"terms":terms,"messages":[{"role":r[1],"ts":r[2],"text":r[3]} for r in window]}
    clause=" OR ".join("text LIKE ? ESCAPE '\\'" for term in terms)
    patterns=[like_pattern(t) for t in terms]
    for name,op,order in (("previous","<","DESC"),("next",">","ASC")):
        other=conn.execute("SELECT id,role,ts,text FROM messages WHERE session=? AND id"+op+"? AND ("+clause+") ORDER BY id "+order+" LIMIT 1",
                           [session,mid]+patterns).fetchone()
        if other: result[name]=message_anchor(conn,session,*other)
    return result

def search(index,query):
    try: return run_search(index,query)
    finally: index.conn.set_progress_handler(None,0)

def run_search(index,query):
    conn=index.conn
    agents=AGENTS or ["none"]
    in_agents="s.agent IN ("+",".join("?"*len(agents))+")"
    end=time.time()+QUERY_SECONDS
    deadline=[end]
    conn.set_progress_handler(lambda: 1 if time.time()>deadline[0] else 0,10000)
    terms=query_terms(query)
    truncated=False
    columns="s.id,s.agent,s.sid,s.title,s.cwd,s.created,s.updated,s.msgs,s.path"
    if not terms:
        rows=[]; seen=set()
        for row in conn.execute("SELECT "+columns+" FROM sessions s WHERE "+in_agents+" AND s.msgs>0 ORDER BY s.updated DESC, s.id DESC",agents):
            # One conversation kept in several files (a reverted Codex thread) is listed once, by its newest.
            if (row[1],row[2]) in seen: continue
            seen.add((row[1],row[2])); rows.append(row)
            if len(rows)>=LIMIT: break
        return {"route":"recent","hits":[hit(row,None,None,None,0) for row in rows],"truncated":False}
    long_terms=[t for t in terms if len(t)>=3]; short=[t for t in terms if len(t)<3]
    likes=lambda words,join: "("+join.join("m.text LIKE ? ESCAPE '\\'" for _ in words)+")"
    def scan(sql,params,plain):
        """The conversations with a matching message, each with its best one: those most recently
        active first, the Agent filter and every term applied before anything is cut, at most
        SESSION_CANDIDATES conversations or ROW_CANDIDATES messages. Also whether it stopped before the end."""
        best={}; seen=[0]
        def take(order):
            for mid,session,role,rank in conn.execute(sql+order,params):
                score=rank*(1.5 if role=="user" else 1.0)
                entry=best.get(session)
                if entry is None:
                    if len(best)>=SESSION_CANDIDATES: return True
                    best[session]=(score,mid,role)
                elif score>entry[0]: best[session]=(score,mid,role)
                seen[0]+=1
                if seen[0]>=ROW_CANDIDATES: return True
            return False
        try:
            # Sorting by the conversation's time reads every match first; given part of the time
            # left and still sorting, the newest messages are streamed instead (no sort, so any
            # answer at all comes before the deadline).
            deadline[0]=time.time()+(end-time.time())*0.6
            try: return best,take(" ORDER BY s.updated DESC, s.id DESC, m.id DESC")
            except sqlite3.OperationalError as error:
                if "interrupt" not in str(error) or seen[0]: raise
                deadline[0]=end
                return best,take(plain)
        except sqlite3.OperationalError as error:
            if "interrupt" not in str(error): raise
            # Out of time: what was found so far is the answer.
            return best,True
        finally:
            deadline[0]=end
    def fts_scan(expression,also):
        return scan("SELECT m.id,m.session,m.role,-bm25(messages_fts) FROM messages_fts JOIN messages m ON m.id=messages_fts.rowid JOIN sessions s ON s.id=m.session WHERE messages_fts MATCH ? AND "+in_agents+("" if not also else " AND "+likes(also," AND ")),
                    [expression]+agents+[like_pattern(t) for t in also]," ORDER BY messages_fts.rowid DESC")
    def like_scan(words,join):
        return scan("SELECT m.id,m.session,m.role,1.0 FROM messages m JOIN sessions s ON s.id=m.session WHERE "+in_agents+" AND "+likes(words,join),
                    agents+[like_pattern(t) for t in words]," ORDER BY m.id DESC")
    def term_scan(term):
        # Trigram needs three characters; a shorter term (two Chinese characters) is matched with LIKE.
        if index.fts and len(term)>=3: return fts_scan(fts_phrase(term),[])
        return like_scan([term]," AND ")
    best={}; route="message"
    try:
        try:
            # As Orca: every term in one message before any of them. In between, every term somewhere
            # in the conversation (a question in one message, the answer in another).
            if index.fts and long_terms:
                best,truncated=fts_scan(" AND ".join(fts_phrase(t) for t in long_terms),short)
            else:
                best,truncated=like_scan(terms," AND ")
            if not best and len(terms)>1:
                route="conversation"; per=[]
                for term in terms:
                    found,cut=term_scan(term); truncated=truncated or cut
                    per.append(found)
                    if not found: break
                common=set(per[0]).intersection(*per[1:]) if per and all(per) else set()
                for session in common:
                    top=max((p[session] for p in per),key=lambda b:b[0])
                    best[session]=(sum(p[session][0] for p in per),top[1],top[2])
                if not best:
                    route="any"
                    for term in terms:
                        found,cut=term_scan(term); truncated=truncated or cut
                        for session,entry in found.items():
                            if session not in best or entry[0]>best[session][0]: best[session]=entry
        except sqlite3.OperationalError as error:
            if "interrupt" in str(error) or not index.fts: raise
            # An FTS table this SQLite cannot read: LIKE still finds the text.
            index.fts=False
            best,truncated=like_scan(terms," AND "); route="message"
        # The newest titles first, so the cut never leaves out the newest.
        titled=set(r[0] for r in conn.execute("SELECT s.id FROM sessions s WHERE "+in_agents+" AND s.msgs>0"+"".join(" AND s.title LIKE ? ESCAPE '\\'" for _ in terms)+" ORDER BY s.updated DESC, s.id DESC LIMIT 200",
                                              agents+[like_pattern(t) for t in terms]).fetchall())
    except sqlite3.OperationalError as error:
        if "interrupt" not in str(error): raise
        truncated=True; titled=set()
    # A title (the Agent's name for the conversation, or its first message) with every term counts too.
    for session in titled:
        if session in best: best[session]=(best[session][0]*1.2+0.5,)+best[session][1:]
        else: best[session]=(0.5,None,None)
    conn.set_progress_handler(None,0)
    ids=list(best.keys()); sessions={}
    for k in range(0,len(ids),500):
        chunk=ids[k:k+500]
        for row in conn.execute("SELECT "+columns+" FROM sessions s WHERE s.id IN ("+",".join("?"*len(chunk))+")",chunk):
            sessions[row[0]]=row
    ranked=[]
    for session,(score,mid,role) in best.items():
        row=sessions.get(session)
        if row is None: continue
        ranked.append((score-0.02*math.log(1+row[7]),row,mid,role))
    if SORT=="newest": ranked.sort(key=lambda r:(-(r[1][6] or 0),-r[0],r[1][0]))
    else: ranked.sort(key=lambda r:(-r[0],-(r[1][6] or 0),r[1][0]))
    # One conversation is one result, though Codex may keep it in several files (a reverted thread's
    # newer rollout, a copy or hard link elsewhere): its best file, in the order just made, stands for it.
    unique=[]; seen=set()
    for entry in ranked:
        conversation=(entry[1][1],entry[1][2])
        if conversation in seen: continue
        seen.add(conversation); unique.append(entry)
    if len(unique)>LIMIT: truncated=True
    ranked=unique[:LIMIT]
    mids=[r[2] for r in ranked if r[2] is not None]; texts={}
    for k in range(0,len(mids),500):
        chunk=mids[k:k+500]
        for mid,ts,text in conn.execute("SELECT id,ts,text FROM messages WHERE id IN ("+",".join("?"*len(chunk))+")",chunk):
            texts[mid]=(ts,text)
    hits=[]
    for score,row,mid,role in ranked:
        found=texts.get(mid)
        item=hit(row,role,found[0] if found else None,snippet(found[1],terms) if found else None,score)
        if found: item["anchor"]=message_anchor(conn,row[0],mid,role,found[0],found[1])
        hits.append(item)
    return {"route":route,"hits":hits,"truncated":truncated}

def hit(row,role,at,parts,score):
    return {"agent":row[1],"id":row[2],"title":row[3] or "","cwd":row[4],"created":row[5],"updated":row[6],"messages":row[7],
            "path":row[8],"role":role,"at":at,"snippet":parts,"score":round(score,4)}

if OP=="context":
    if not os.path.isfile(DB): finish({"v":V,"context":None})
    if not own_directory(): finish({"v":V,"error":"unsafe"})
    try:
        from urllib.parse import quote
        conn=sqlite3.connect("file:"+quote(DB)+"?mode=ro",uri=True,timeout=2)
        until=time.time()+QUERY_SECONDS
        conn.set_progress_handler(lambda: 1 if time.time()>until else 0,10000)
        conn.execute("BEGIN")
        finish({"v":V,"context":match_context(conn,req.get("context"),query_terms(QUERY))})
    except sqlite3.DatabaseError:
        finish({"v":V,"error":"index"})

if OP=="status":
    if not os.path.isfile(DB): finish({"v":V,"op":"status","index":{"built":False,"sqlite":sqlite3.sqlite_version}})
    try:
        index=Index(False)
        finish({"v":V,"op":"status","index":index.status()})
    except UnsafeDirectory:
        finish({"v":V,"error":"unsafe"})
    except sqlite3.DatabaseError:
        finish({"v":V,"error":"index"})

try:
    index=Index(True)
except UnsafeDirectory:
    finish({"v":V,"error":"unsafe"})
except OSError:
    finish({"v":V,"error":"write"})
except sqlite3.DatabaseError:
    finish({"v":V,"error":"index"})
answer={"v":V,"op":OP}
try:
    answer["pass"]=index_pass(index,SECONDS)
except sqlite3.DatabaseError:
    # A disk that is full or read-only: what is indexed is still searched.
    answer["pass"]={"error":"write"}
if OP=="search":
    try: answer.update(search(index,QUERY))
    except sqlite3.DatabaseError: finish({"v":V,"error":"index"})
answer["index"]=index.status()
answer["ms"]=int((time.time()-START)*1000)
finish(answer)
