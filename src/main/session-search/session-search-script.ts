/*
 * What is indexed and how a query is answered follow Orca's agent session search
 * (https://github.com/stablyai/orca, src/main/ai-vault-search and src/main/ai-vault/scanners):
 * user and assistant text only (tool calls and their output are not indexed), Claude Code's own
 * bookkeeping turns and Codex's injected context left out, Codex worker threads skipped, the title
 * as the Agent named the conversation or else its first real prompt, every term in one message
 * before any of them (in between, this one also tries every term anywhere in the conversation),
 * user text weighted above the Agent's, and a slight preference for shorter conversations. Unlike Orca's (unicode61) index this one uses
 * SQLite's trigram tokenizer, so Chinese is found by any part of a sentence.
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

import remoteSessionSearch from "../../../crates/elo-workspace/src/remote_session_search.py?raw";

/**
 * Runs on a host (or this Mac) as `python3 -I -B -c <script>`, the request
 * (session-search-protocol.ts) as JSON on stdin, one ASCII JSON line on stdout. Nothing typed
 * reaches a shell: the query only ever travels on stdin and into bound SQL parameters, and an FTS
 * term is always quoted. It reads the Agents' record directories (Claude Code's projects under
 * CLAUDE_CONFIG_DIR or ~/.claude, Codex's sessions and archived_sessions under CODEX_HOME or
 * ~/.codex) and writes only inside its index directory: ~/.moshi/search/ on a host, the directory
 * Moshi names (`dir`) on this Mac. -I: nothing is imported from the working directory or the user's
 * site-packages and PYTHON* variables are ignored; -B: no bytecode is written. Python 3.6+.
 *
 * Every pass is bounded: by its time budget (files newest first; one stopped early goes on from
 * where it stopped next time), by a per-message length, by the results returned and by the query's
 * own deadline. Files are followed by device, inode, size and modification time: one that grew is
 * read from the offset reached, one rewritten is read again, one deleted is dropped.
 *
 * Omit only the shared file's license header and preserve the original script's leading and trailing LF.
 */
export const sessionSearchScript = remoteSessionSearch.replaceAll("\r\n", "\n").replace(/^(?:#.*\n)+/u, "");

/**
 * Reuse the canonical parser, ownership checks and ranking functions. The
 * shared script's normal entry point opens a writer and walks the entire
 * history even with seconds=0. Keep it exclusively for background passes.
 */
const entry = sessionSearchScript.indexOf('\nif OP=="context":');
if (entry < 0) throw new Error("Session search script entry point changed");
export const sessionQueryScript = sessionSearchScript.slice(0, entry) + String.raw`
from types import SimpleNamespace
from urllib.parse import quote

if OP!="search": finish({"v":V,"error":"request"})
def unbuilt():
    finish({"v":V,"hits":[],"index":{"built":False}})
if not os.path.isfile(DB): unbuilt()
if not own_directory(): finish({"v":V,"error":"unsafe"})
try:
    conn=sqlite3.connect("file:"+quote(DB)+"?mode=ro",uri=True,timeout=2)
    conn.execute("BEGIN")
    if not conn.execute("SELECT 1 FROM sqlite_master WHERE name='meta'").fetchone(): unbuilt()
    meta=dict(conn.execute("SELECT key,value FROM meta"))
    if meta.get("schema")!=SCHEMA: unbuilt()
    fts=FTS_ALLOWED and bool(conn.execute("SELECT 1 FROM sqlite_master WHERE name='messages_fts'").fetchone())
    index=SimpleNamespace(conn=conn,fts=fts)
    result=search(index,QUERY)
    result.update(v=V,index={"built":True,"mode":"trigram" if index.fts else "like",
        "lastPass":int(meta.get("last_pass") or 0),"due":int(meta.get("due") or 0),"partial":meta.get("partial")=="1"})
    finish(result)
except (sqlite3.DatabaseError,ValueError):
    finish({"v":V,"error":"index"})
`;
