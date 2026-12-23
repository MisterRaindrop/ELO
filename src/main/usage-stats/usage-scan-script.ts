/*
 * The record rules follow Orca (https://github.com/stablyai/orca); see usage-scan-local.ts, which
 * this script mirrors line for line (the tests run both on the same fixtures).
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
 * Runs on a host as `python3 -I -B -c <script>`, the request (usage-scan-protocol.ts) on stdin, one
 * JSON line on stdout. Read-only: it lists the Agents' record directories and reads files, nothing
 * else; it writes no file, cache or install on the host (-I: no module is imported from the working
 * directory or the user's site-packages, PYTHON* variables are ignored; -B: no bytecode is written). Python 3.6+ under any locale: paths stay bytes,
 * stdin is decoded as UTF-8 and the answer is ASCII JSON. The run stops at a line boundary when its
 * time or output budget is spent and says so; Moshi goes on from the offsets it reached.
 */
export const usageScanScript = String.raw`
import os,sys,json,time,hashlib,re,calendar,math,stat
try: import sqlite3
except Exception: sqlite3=None
try: from urllib.parse import unquote,quote
except Exception: unquote=quote=None
START=time.time()
def out(value):
    sys.stdout.buffer.write(json.dumps(value,separators=(",",":")).encode("ascii")+b"\n"); sys.stdout.flush()
def b(text): return text.encode("utf-8","surrogateescape")
def u(data): return data.decode("utf-8","surrogateescape")
try: req=json.loads(sys.stdin.buffer.read().decode("utf-8","surrogateescape"))
except ValueError: req=None
if not isinstance(req,dict) or req.get("v")!=1: out({"v":1,"error":"request"}); sys.exit(0)
def number(v,default,low,high):
    return min(max(v,low),high) if isinstance(v,(int,float)) and not isinstance(v,bool) and math.isfinite(v) else default
DEADLINE=START+number(req.get("seconds"),20,1,600)
MAX_BYTES=number(req.get("maxBytes"),4000000,1000,12000000)
LINE_LIMIT=int(number(req.get("lineLimit"),16777216,64,67108864))
WHOLE_JSON_LIMIT=int(number(req.get("lineLimit"),67108864,64,134217728))
PENDING_LIMIT=20
STRING_LIMIT=1024
MAX_FILES=300000
agents=[a for a in (req.get("agents") or []) if a in ("claude","codex","google")]
def no_constants(name): raise ValueError(name)
def parse(line): return json.loads(line.decode("utf-8","replace"),parse_constant=no_constants)
def num(v): return v if isinstance(v,(int,float)) and not isinstance(v,bool) and math.isfinite(v) else 0
def text(v):
    if not isinstance(v,str): return None
    v=v.strip()[:STRING_LIMIT]
    return v or None
def jnum(n): return str(int(n)) if isinstance(n,float) and n.is_integer() and abs(n)<1e21 else (repr(n) if isinstance(n,float) else str(n))
def key_of(raw): return hashlib.sha1(raw.encode("utf-8","surrogatepass")).hexdigest()[:16]
SURROGATE=re.compile(r"[\ud800-\udfff]")
def gsafe(v): return SURROGATE.sub("\ufffd",v)
def gkey_of(raw): return hashlib.sha1(gsafe(raw).encode("utf-8")).hexdigest()[:16]
def gnum(v): return max(0,int(num(v)))
def gtext(v):
    if not isinstance(v,str): return None
    v=v.strip()
    if not v: return None
    v=gsafe(v)[:STRING_LIMIT]
    return v or None
def safe_int(v):
    if isinstance(v,bool): return None
    if isinstance(v,int) and abs(v)<=9007199254740991: return v
    if isinstance(v,float) and math.isfinite(v) and v.is_integer() and abs(v)<=9007199254740991: return int(v)
    return None
def first_dir(v):
    if not isinstance(v,list): return None
    for item in v:
        d=gtext(item)
        if d: return d
    return None
STAMP=re.compile(r"^([0-9]{4})-([0-9]{2})-([0-9]{2})T([0-9]{2}):([0-9]{2}):([0-9]{2})(?:\.[0-9]+)?(Z|[+-][0-9]{2}:?[0-9]{2})?$")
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
def texts(v,depth=0,into=None):
    if into is None: into=[]
    if depth>20: return into
    if isinstance(v,str): into.append(v)
    elif isinstance(v,list):
        for item in v: texts(item,depth+1,into)
    elif isinstance(v,dict):
        for item in v.values(): texts(item,depth+1,into)
    return into
PR_URL=re.compile(r"https?://[A-Za-z0-9.-]+(?::[0-9]+)?/[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+/pull/[0-9]+")
EXIT_CODE=re.compile(r"(?:\"exit_code\"\s*:\s*|Process exited with code |Exit code:\s*)(-?[0-9]+)")
def runs_pr_create(v): return any("gh pr create" in t and "--dry-run" not in t for t in texts(v))
def created_pull_request(output):
    body="\n".join(texts(output))
    if "already exists" in body: return None
    if any(int(code)!=0 for code in EXIT_CODE.findall(body)): return None
    urls=[url for url in PR_URL.findall(body) if len(url)<=300]
    return urls[-1] if urls else None
def remember(pending,ident):
    if ident not in pending: pending.append(ident)
    while len(pending)>PENDING_LIMIT: pending.pop(0)
def codex_model(v):
    if not isinstance(v,dict): return None
    direct=text(v.get("model")) or text(v.get("model_name"))
    if direct: return direct
    info=v.get("info")
    if isinstance(info,dict):
        found=text(info.get("model")) or text(info.get("model_name"))
        if found: return found
        if isinstance(info.get("metadata"),dict):
            found=text(info["metadata"].get("model"))
            if found: return found
    return text(v["metadata"].get("model")) if isinstance(v.get("metadata"),dict) else None
def raw_usage(v):
    if not isinstance(v,dict): return None
    i=num(v.get("input_tokens")); c=v.get("cached_input_tokens")
    c=num(v.get("cache_read_input_tokens") if c is None else c)
    o=num(v.get("output_tokens")); r=num(v.get("reasoning_output_tokens")); t=num(v.get("total_tokens"))
    return [i,c,o,r,t if t>0 else i+o]
def usage_equal(a,p): return a[0]==p[0] and a[1]==p[1] and a[2]==p[2] and a[3]==p[3]
def monotonic(a,p): return a[0]>=p[0] and a[1]>=p[1] and a[2]>=p[2] and a[3]>=p[3]
def magnitude(a): return a[0]+a[1]+a[2]+a[3]
def stale_regression(cur,prev,last):
    pt=magnitude(prev); ct=magnitude(cur); lt=magnitude(last)
    if pt<=0 or ct<=0 or lt<=0: return False
    return ct*100>=pt*98 or ct+lt*2>=pt
def resolve(total,last,prev):
    if total and last and prev:
        if usage_equal(total,prev): return None
        if not monotonic(total,prev) and stale_regression(total,prev,last): return None
        return ("event",last,total)
    if total and last: return ("event",last,total)
    if total and prev:
        if usage_equal(total,prev): return None
        if not monotonic(total,prev): return ("baseline",None,total)
        return ("event",[max(total[k]-prev[k],0) for k in range(5)],total)
    if total: return ("event",total,total)
    if last and prev: return ("event",last,[prev[k]+last[k] for k in range(5)])
    if last: return ("event",last,None)
    return None
def event_key(identity,total,last):
    tup=lambda x: ",".join(jnum(n) for n in x) if x else ""
    return identity+"|"+tup(total)+"|"+tup(last)

strings=[]; index={}; est=[0]
def grow(n): est[0]+=n
def intern(v):
    if v is None: return -1
    v=v[:STRING_LIMIT]
    i=index.get(v)
    if i is None:
        i=len(strings); strings.append(v); index[v]=i; grow(len(json.dumps(v))+1)
    return i
def spent(): return est[0]>=MAX_BYTES or time.time()>DEADLINE

class Round:
    def __init__(self,agent,fallback,ctx):
        self.agent=agent; self.fallback=fallback; self.ctx=ctx
        self.records=[]; self.prs=[]; self.turns={}; self.events=set()
    def pending(self):
        if not isinstance(self.ctx.get("pr"),list): self.ctx["pr"]=[]
        return self.ctx["pr"]
    def add_pr(self,url,ts):
        if url is None or ts is None or any(known==url for known,_ in self.prs): return
        self.prs.append([url,ts]); grow(len(json.dumps(url))+16)
    def line(self,line):
        if self.agent=="claude": self.claude(line)
        elif self.agent=="codex": self.codex(line)
        else: self.google_line(line)
    def google_json(self,v,start_index):
        messages=v["messages"]
        session=gtext(v.get("sessionId")) or self.fallback
        cwd=gtext(v.get("cwd")) or gtext(v.get("workingDirectory")) or first_dir(v.get("directories"))
        doc_ts=gtext(v.get("lastUpdated")) or gtext(v.get("startTime"))
        idx=start_index
        while idx<len(messages):
            if idx>start_index and spent(): return (idx,False)
            msg=messages[idx]
            if isinstance(msg,dict) and isinstance(msg.get("tokens"),dict):
                tk=msg["tokens"]
                raw_in=gnum(tk.get("input")); raw_c=gnum(tk.get("cached"))
                cached=min(raw_c,raw_in); tool_tk=gnum(tk.get("tool"))
                new_in=max(raw_in-cached,0)+tool_tk
                thoughts=gnum(tk.get("thoughts")); out_tk=gnum(tk.get("output"))+thoughts
                total=new_in+cached+out_tk
                if total>0:
                    ts_str=gtext(msg.get("timestamp")) or doc_ts
                    if ts_str:
                        model=gtext(msg.get("model"))
                        long=1 if new_in+cached>200000 else 0
                        mid=gtext(msg.get("id"))
                        raw_key=("gemini:"+session+":"+mid) if mid else ("gemini:"+session+":"+ts_str+":"+str(idx))
                        key=gkey_of(raw_key)
                        if key not in self.events:
                            self.events.add(key)
                            tup=[key,stamp(ts_str),intern(session),intern(model),intern(cwd),new_in,cached,out_tk,thoughts,total,long]
                            self.records.append(tup); grow(len(json.dumps(tup,separators=(",",":")))+1)
            idx+=1
        return (idx,True)
    def google_line(self,line):
        if b"input_tokens" not in line and b"output_tokens" not in line and b"tokens" not in line \
                and b"sessionId" not in line and b"$set" not in line and b"directories" not in line: return
        try: v=parse(line)
        except (ValueError,RecursionError): return
        if not isinstance(v,dict): return
        ctx=self.ctx
        if isinstance(v.get("$set"),dict):
            p=v["$set"]
            ctx["cwd"]=gtext(p.get("cwd")) or gtext(p.get("workingDirectory")) or first_dir(p.get("directories")) or ctx.get("cwd")
            ctx["ts"]=gtext(p.get("lastUpdated")) or gtext(p.get("startTime")) or ctx.get("ts")
            return
        if isinstance(v.get("sessionId"),str) and not isinstance(v.get("tokens"),dict) and "input_tokens" not in v and "output_tokens" not in v:
            ctx["sid"]=gtext(v.get("sessionId")) or ctx.get("sid")
            ctx["cwd"]=gtext(v.get("cwd")) or gtext(v.get("workingDirectory")) or first_dir(v.get("directories")) or ctx.get("cwd")
            ctx["ts"]=gtext(v.get("lastUpdated")) or gtext(v.get("startTime")) or ctx.get("ts")
            return
        if isinstance(v.get("tokens"),dict):
            tk=v["tokens"]
            raw_in=gnum(tk.get("input")); raw_c=gnum(tk.get("cached"))
            cached=min(raw_c,raw_in); tool_tk=gnum(tk.get("tool"))
            new_in=max(raw_in-cached,0)+tool_tk
            thoughts=gnum(tk.get("thoughts")); out_tk=gnum(tk.get("output"))+thoughts
            total=new_in+cached+out_tk
            if total<=0: return
            ts_str=gtext(v.get("timestamp")) or ctx.get("ts")
            if not ts_str: return
            session=ctx.get("sid") or self.fallback
            model=gtext(v.get("model")); cwd=ctx.get("cwd")
            long=1 if new_in+cached>200000 else 0
            mid=gtext(v.get("id"))
            raw_key=("gemini:"+session+":"+mid) if mid else ("gemini:"+session+":"+ts_str+":"+str(new_in)+":"+str(cached)+":"+str(out_tk))
            key=gkey_of(raw_key)
            if key in self.events: return
            self.events.add(key)
            tup=[key,stamp(ts_str),intern(session),intern(model),intern(cwd),new_in,cached,out_tk,thoughts,total,long]
            self.records.append(tup); grow(len(json.dumps(tup,separators=(",",":")))+1)
            return
        i=gnum(v.get("input_tokens"))
        c=v.get("cache_read_tokens"); c=gnum(v.get("cached_input_tokens") if c is None else c)
        o=gnum(v.get("output_tokens"))
        r=v.get("reasoning_tokens")
        if r is None: r=v.get("thought_tokens")
        if r is None: r=v.get("thoughts_tokens")
        r=min(gnum(r),o)
        total=i+c+o
        if total<=0: return
        ts_str=gtext(v.get("created_at")) or gtext(v.get("timestamp"))
        if not ts_str: return
        session=gtext(v.get("conversation_id")) or gtext(v.get("session_id")) or gtext(v.get("sessionId")) or self.fallback
        model=gtext(v.get("model")); cwd=gtext(v.get("cwd")) or ctx.get("cwd")
        long=1 if i+c>200000 else 0
        step=safe_int(v.get("step_index"))
        raw_key=("agy:"+session+":"+str(step)) if step is not None else ("agy:"+session+":"+ts_str+":"+str(i)+":"+str(c)+":"+str(o))
        key=gkey_of(raw_key)
        if key in self.events: return
        self.events.add(key)
        tup=[key,stamp(ts_str),intern(session),intern(model),intern(cwd),i,c,o,r,total,long]
        self.records.append(tup); grow(len(json.dumps(tup,separators=(",",":")))+1)
    def claude(self,line):
        pending=self.ctx.get("pr") if isinstance(self.ctx.get("pr"),list) else []
        wants_turn=b"assistant" in line
        wants_call=b"gh pr create" in line
        wants_result=len(pending)>0 and b"/pull/" in line
        if not (wants_turn or wants_call or wants_result): return
        try: v=parse(line)
        except (ValueError,RecursionError): return
        if not isinstance(v,dict): return
        message=v.get("message") if isinstance(v.get("message"),dict) else {}
        if v.get("type")=="assistant":
            self.claude_turn(v,message)
            if wants_call and isinstance(message.get("content"),list):
                for block in message["content"]:
                    if isinstance(block,dict) and block.get("type")=="tool_use" and text(block.get("id")) and runs_pr_create(block.get("input")):
                        remember(self.pending(),text(block.get("id")))
        elif v.get("type")=="user" and wants_result and isinstance(message.get("content"),list):
            for block in message["content"]:
                if not isinstance(block,dict) or block.get("type")!="tool_result": continue
                ident=text(block.get("tool_use_id"))
                if ident is None or ident not in pending: continue
                pending.remove(ident)
                if block.get("is_error") is True: continue
                self.add_pr(created_pull_request(block.get("content")),stamp(v.get("timestamp")))
    def claude_turn(self,v,message):
        session=v.get("sessionId") if isinstance(v.get("sessionId"),str) and v.get("sessionId") else self.fallback
        if not isinstance(v.get("timestamp"),str) or not v.get("timestamp"): return
        usage=message.get("usage") if isinstance(message.get("usage"),dict) else {}
        i=num(usage.get("input_tokens")); o=num(usage.get("output_tokens"))
        cr=num(usage.get("cache_read_input_tokens")); cw=num(usage.get("cache_creation_input_tokens"))
        creation=usage.get("cache_creation")
        cw1=min(num(creation.get("ephemeral_1h_input_tokens") if isinstance(creation,dict) else None),cw)
        if i+o+cr+cw<=0: return
        mid=text(message.get("id")); rid=text(v.get("requestId")); uid=text(v.get("uuid"))
        raw=(mid+":"+rid) if mid and rid else ("msg:"+mid) if mid else ("uuid:"+uid) if uid else None
        key=None if raw is None else key_of(raw)
        seen=None if key is None else self.turns.get(key)
        if seen is not None:
            seen[5]=max(seen[5],i); seen[6]=max(seen[6],o); seen[7]=max(seen[7],cr); seen[8]=max(seen[8],cw); seen[9]=max(seen[9],cw1)
            return
        model=message.get("model") if isinstance(message.get("model"),str) else None
        cwd=v.get("cwd") if isinstance(v.get("cwd"),str) else None
        tup=[key,stamp(v.get("timestamp")),intern(session),intern(model),intern(cwd),i,o,cr,cw,cw1]
        if key is not None: self.turns[key]=tup
        self.records.append(tup); grow(len(json.dumps(tup,separators=(",",":")))+1)
    def codex(self,line):
        ctx=self.ctx
        pending=ctx.get("pr") if isinstance(ctx.get("pr"),list) else []
        wants_usage=b"session_meta" in line or b"turn_context" in line or b"token_count" in line
        wants_call=b"gh pr create" in line
        wants_result=len(pending)>0 and b"/pull/" in line
        if not (wants_usage or wants_call or wants_result): return
        try: v=parse(line)
        except (ValueError,RecursionError): return
        if not isinstance(v,dict) or not v.get("type") or not isinstance(v.get("payload"),dict): return
        p=v["payload"]; kind=v.get("type")
        if kind=="session_meta":
            ctx["sid"]=text(p.get("id")) or ctx["sid"]
            ctx["scwd"]=text(p.get("cwd"))
            if not ctx["cwd"] and ctx["scwd"]: ctx["cwd"]=ctx["scwd"]
        elif kind=="turn_context":
            ctx["turn"]=text(p.get("turn_id"))
            ctx["cwd"]=text(p.get("cwd")) or ctx["cwd"] or ctx["scwd"]
            ctx["model"]=codex_model(p) or ctx["model"]
        elif kind=="event_msg" and p.get("type")=="token_count":
            self.codex_event(ctx,v,p)
        elif kind=="response_item":
            call=text(p.get("call_id"))
            if call is None: return
            if wants_call and p.get("type") in ("function_call","custom_tool_call","local_shell_call") and runs_pr_create(p):
                remember(self.pending(),call)
            elif wants_result and p.get("type") in ("function_call_output","custom_tool_call_output") and call in pending:
                pending.remove(call)
                self.add_pr(created_pull_request(p.get("output")),stamp(v.get("timestamp")))
    def codex_event(self,ctx,v,p):
        if not isinstance(v.get("timestamp"),str) or not v.get("timestamp") or not isinstance(p.get("info"),dict): return
        total=raw_usage(p["info"].get("total_token_usage")); last=raw_usage(p["info"].get("last_token_usage"))
        prev=ctx.get("prev") if isinstance(ctx.get("prev"),list) and len(ctx.get("prev"))==5 else None
        res=resolve(total,last,prev)
        if res is None: return
        if res[0]=="baseline":
            ctx["prev"]=list(res[2]); return
        d=list(res[1]); d[1]=min(d[1],d[0])
        if d[0]==0 and d[1]==0 and d[2]==0 and d[3]==0 and d[4]==0: return
        ctx["prev"]=list(res[2]) if res[2] is not None else None
        long=last is not None and d[0]>272000
        key=key_of(event_key(ctx["turn"] if total and ctx["turn"] else v["timestamp"],total,last))
        if key in self.events: return
        self.events.add(key)
        tup=[key,stamp(v["timestamp"]),intern(ctx["sid"]),intern(codex_model(p) or ctx["model"]),intern(ctx["cwd"] or ctx["scwd"]),d[0],d[1],d[2],d[3],d[4],1 if long else 0]
        self.records.append(tup); grow(len(json.dumps(tup,separators=(",",":")))+1)

def strings_of(v): return [x for x in v if isinstance(x,str)][-PENDING_LIMIT:] if isinstance(v,list) else []
def context(agent,saved,fallback):
    """The saved parse state at the offset, or a fresh one; anything malformed starts fresh."""
    saved=saved if isinstance(saved,dict) else {}
    ctx={}
    if agent=="codex":
        opt=lambda name: saved.get(name) if isinstance(saved.get(name),str) else None
        prev=saved.get("prev")
        ok=isinstance(prev,list) and len(prev)==5 and all(isinstance(n,(int,float)) and not isinstance(n,bool) for n in prev)
        ctx={"sid":saved["sid"] if isinstance(saved.get("sid"),str) and saved.get("sid") else fallback,
             "scwd":opt("scwd"),"cwd":opt("cwd"),"model":opt("model"),"turn":opt("turn"),"prev":list(prev) if ok else None}
    if agent=="google":
        mi=safe_int(saved.get("mi"))
        if mi is not None and mi>=0: ctx["mi"]=mi
        sid=gtext(saved.get("sid"))
        if sid is not None: ctx["sid"]=sid
        cwd=gtext(saved.get("cwd"))
        if cwd is not None: ctx["cwd"]=cwd
        ts=gtext(saved.get("ts"))
        if ts is not None: ctx["ts"]=ts
    if strings_of(saved.get("pr")): ctx["pr"]=strings_of(saved.get("pr"))
    return ctx
def read_at(f,pos,n):
    f.seek(pos); return f.read(n)
def evidence(f,offset):
    h=hashlib.sha1(); h.update(read_at(f,0,min(offset,1024)))
    start=max(0,offset-256); h.update(read_at(f,start,offset-start))
    return h.hexdigest()[:16]

def ws_path(v):
    raw=gtext(v)
    if not raw: return None
    if raw.startswith("file://"):
        rest=raw[7:]
        for sep in ("?","#"):
            idx=rest.find(sep)
            if idx>=0: rest=rest[:idx]
        if rest.startswith("/"): encoded=rest
        else:
            slash=rest.find("/")
            if slash<0: return None
            encoded=rest[slash:]
        decoded=unquote(encoded) if unquote else encoded
        cleaned=gtext(decoded)
        return cleaned if (cleaned and cleaned.startswith("/")) else None
    return raw if raw.startswith("/") else None
def load_ag_workspaces(ag_homes):
    res={}
    for ag_home in ag_homes:
        db_path=os.path.join(ag_home,"conversation_summaries.db")
        if sqlite3 and quote and os.path.isfile(db_path):
            con=None
            try:
                con=sqlite3.connect("file:"+quote(db_path)+"?mode=ro",uri=True)
                for cid,uris_raw in con.execute("SELECT conversation_id, workspace_uris FROM conversation_summaries"):
                    c=gtext(cid)
                    if not c or not isinstance(uris_raw,str): continue
                    try: uris=json.loads(uris_raw)
                    except (ValueError,RecursionError): continue
                    if isinstance(uris,list):
                        for uri in uris:
                            p=ws_path(uri)
                            if p: res[c]=p; break
            except Exception: pass
            finally:
                if con is not None:
                    try: con.close()
                    except Exception: pass
        hist_path=os.path.join(ag_home,"history.jsonl")
        try:
            st=os.stat(hist_path)
            if stat.S_ISREG(st.st_mode) and 0<st.st_size<=16*1024*1024:
                with open(hist_path,"rb") as hf:
                    for raw_line in hf:
                        if b"conversationId" not in raw_line or b"workspace" not in raw_line: continue
                        try: obj=parse(raw_line)
                        except (ValueError,RecursionError): continue
                        if not isinstance(obj,dict): continue
                        c=gtext(obj.get("conversationId")); p=ws_path(obj.get("workspace"))
                        if c and p: res[c]=p
        except OSError: pass
    return res

home=os.path.expanduser("~")
roots=[]
ag_workspaces={}
if "claude" in agents:
    base=os.environ.get("CLAUDE_CONFIG_DIR") or os.path.join(home,".claude")
    roots+=[("claude",os.path.join(base,"projects")),("claude",os.path.join(base,"transcripts"))]
if "codex" in agents:
    roots.append(("codex",os.path.join(os.environ.get("CODEX_HOME") or os.path.join(home,".codex"),"sessions")))
if "google" in agents:
    gbase=os.environ.get("GEMINI_CONFIG_DIR") or os.path.join(home,".gemini")
    gcli=os.path.join(os.environ["GEMINI_CLI_HOME"],".gemini") if os.environ.get("GEMINI_CLI_HOME") else gbase
    abase=os.environ.get("ANTIGRAVITY_HOME") or os.path.join(gbase,"antigravity-cli")
    aide=os.path.join(gbase,"antigravity")
    ag_workspaces=load_ag_workspaces(list(dict.fromkeys([abase,aide])))
    added=set()
    for d in (os.path.join(abase,"brain"),os.path.join(aide,"brain"),os.path.join(gcli,"tmp")):
        if d not in added: added.add(d); roots.append(("google",d))
def is_usage_file(agent,directory,name):
    if agent=="google":
        if name==b"transcript.jsonl": return True
        if os.path.basename(directory)==b"chats":
            return name.endswith(b".jsonl") or (name.startswith(b"session-") and name.endswith(b".json"))
        return False
    return name.endswith(b".jsonl")
def fallback_session(agent,path):
    name=os.path.basename(path)
    if agent=="google":
        if name.endswith(b".json"): return u(name[:-5])
        if name!=b"transcript.jsonl": return u(name[:-6] if name.endswith(b".jsonl") else name)
        parts=[p for p in u(path).split("/") if p]
        if len(parts)>=4 and parts[-1]=="transcript.jsonl" and parts[-2]=="logs" and parts[-3]==".system_generated": return parts[-4]
        if len(parts)>=2: return parts[-2]
    return u(name[:-6] if name.endswith(b".jsonl") else name)
found=[]; seen=set(); walked=True; listed_all=True
for agent,root in roots:
    stack=[b(root)]
    while stack and walked:
        if time.time()>DEADLINE: walked=False; break
        directory=stack.pop()
        try: it=os.scandir(directory)
        except (FileNotFoundError,NotADirectoryError): continue
        except OSError:
            # Not listed (permissions, I/O): no file under it may be called gone this round.
            listed_all=False; continue
        try:
            for e in it:
                if len(found)>=MAX_FILES or time.time()>DEADLINE: walked=False; break
                try:
                    if e.is_dir(follow_symlinks=False): stack.append(e.path)
                    elif is_usage_file(agent,directory,e.name) and e.is_file(follow_symlinks=False) and e.path not in seen:
                        seen.add(e.path); found.append((agent,e.path))
                except OSError: pass
        finally: it.close()
    if not walked: break
found.sort(key=lambda item: item[1])
known={}
for n,k in enumerate(req.get("known") or []):
    if isinstance(k,list) and len(k)>=8 and isinstance(k[0],str): known[b(k[0])]=(n,k)
files=[]; stopped=False; skipped=0; unreadable=0
for agent,path in found:
    if spent(): stopped=True; break
    try: f=open(path,"rb")
    except OSError: unreadable+=1; continue
    try:
      with f:
          info=os.fstat(f.fileno())
          if not stat.S_ISREG(info.st_mode): continue
          # The later of mtime and ctime: a rewrite that restores the mtime still changes the ctime.
          ident="%d:%d"%(info.st_dev,info.st_ino); size=info.st_size; mtime=max(info.st_mtime_ns,info.st_ctime_ns)//1000000
          k=known.get(path,(None,None))[1]
          unchanged=k is not None and k[1]==ident and k[2]==size and k[3]==mtime
          fallback=fallback_session(agent,path)
          resolved_cwd=ag_workspaces.get(fallback) if (agent=="google" and os.path.basename(path)==b"transcript.jsonl") else None
          prev_ctx=k[7] if (k is not None and isinstance(k[7],dict)) else None
          needs_cwd_backfill=resolved_cwd is not None and (prev_ctx is None or not gtext(prev_ctx.get("cwd")))
          if unchanged and k[6] is True and not needs_cwd_backfill: continue
          whole_json=agent=="google" and path.endswith(b".json")
          if whole_json:
              if size==0: continue
              if size>WHOLE_JSON_LIMIT: skipped+=1; continue
              try: doc=parse(read_at(f,0,size))
              except (ValueError,RecursionError): unreadable+=1; continue
              if not isinstance(doc,dict) or not isinstance(doc.get("messages"),list): unreadable+=1; continue
              offset=0; saved=None; start_mi=0
              prev_mi=safe_int(prev_ctx.get("mi")) if prev_ctx is not None else None
              if unchanged and k is not None and k[6] is False and prev_mi is not None and prev_mi>=0 \
                      and isinstance(k[4],int) and not isinstance(k[4],bool) and 0<=k[4]<=size and evidence(f,k[4])==k[5]:
                  offset=k[4]; saved=k[7]; start_mi=prev_mi
              rnd=Round(agent,fallback,context(agent,saved,fallback))
              start=offset
              next_mi,completed=rnd.google_json(doc,start_mi)
              pos=size if completed else min(next_mi,max(size-1,0))
              if not completed:
                  stopped=True
                  if pos<=start: break
                  rnd.ctx["mi"]=next_mi
              else:
                  rnd.ctx.pop("mi",None)
              entry={"p":u(path),"a":agent,"i":ident,"s":size,"m":mtime,"from":start,"o":pos,"ev":evidence(f,pos),
                     "e":completed,"c":rnd.ctx,"r":rnd.records,"pr":rnd.prs}
              grow(300+len(json.dumps(entry["p"]))+len(json.dumps(entry["c"])))
              files.append(entry)
              if stopped: break
              continue
          offset=0; saved=None
          # Resumed only where the file is as left (a round that stopped early) or has grown; a file
          # changed without growing was rewritten and is read again from the start.
          if not needs_cwd_backfill and k is not None and k[1]==ident and isinstance(k[4],int) and not isinstance(k[4],bool) and 0<=k[4]<=size \
                  and (unchanged or (isinstance(k[2],int) and size>k[2])) and evidence(f,k[4])==k[5]:
              offset=k[4]; saved=k[7]
          ctx_init=context(agent,saved,fallback)
          if agent=="google" and resolved_cwd is not None and not ctx_init.get("cwd"): ctx_init["cwd"]=resolved_cwd
          rnd=Round(agent,fallback,ctx_init)
          start=offset; pos=offset; complete=False
          f.seek(offset)
          while True:
              if pos>=size: complete=True; break
              line=f.readline(LINE_LIMIT)
              if not line or pos+len(line)>size: complete=True; break
              if not line.endswith(b"\n"):
                  if len(line)<LINE_LIMIT: complete=True; break
                  # A line longer than the limit (tool output, never a usage record in practice) is passed over unread.
                  length=len(line); ended=False
                  while True:
                      if time.time()>DEADLINE: break
                      more=f.readline(LINE_LIMIT)
                      if not more: break
                      length+=len(more)
                      if more.endswith(b"\n"): ended=True; break
                  if not ended and time.time()>DEADLINE: stopped=True; break
                  if not ended or pos+length>size: complete=True; break
                  if spent(): stopped=True; break
                  pos+=length; skipped+=1; continue
              if spent(): stopped=True; break
              pos+=len(line)
              rnd.line(line)
          entry={"p":u(path),"a":agent,"i":ident,"s":size,"m":mtime,"from":start,"o":pos,"ev":evidence(f,pos),
                 "e":complete and not stopped,"c":rnd.ctx,"r":rnd.records,"pr":rnd.prs}
          grow(300+len(json.dumps(entry["p"]))+len(json.dumps(entry["c"])))
          files.append(entry)
    except (OSError,ValueError,RecursionError,KeyError,TypeError,IndexError,AttributeError): unreadable+=1
    if stopped: break
paths=set(path for _,path in found)
gone=sorted(n for p,(n,k) in known.items() if p not in paths) if walked and listed_all else []
out({"v":1,"t":strings,"f":files,"g":gone,"x":stopped or not walked,"w":walked,"n":skipped,"u":unreadable})
`;
