import type { IPty } from "node-pty";
import { describe, expect, it, vi } from "vitest";
import { Session } from "./session";
import { PROGRAM_STATUS_QUERY_REPLY } from "../../shared/program-status/protocol";

function setup(seed?: ReturnType<Session["snapshot"]>) {
  let output!: (data:string)=>void; let exit!: ()=>void;
  const write=vi.fn();
  const onProgramStatus=vi.fn();
  const pty={pid:9001,onData:(cb:typeof output)=>{output=cb;},onExit:(cb:(event:{exitCode:number})=>void)=>{exit=()=>cb({exitCode:0});},write} as unknown as IPty;
  const session=new Session({id:"reports",name:"reports",cwd:".",cols:80,rows:24,daemonSocketPath:"/unused",spawnPty:()=>pty,seed,onProgramStatus});
  return {session,output,write,onProgramStatus,close:()=>{exit();session.dispose();}};
}
describe("daemon PTY program reports",()=>{
  it("drops a previous result on command start even if the new program sends no OSC report", () => {
    const t = setup();
    try {
      t.output("\x1b]7501;state=done:app=pi\x07\x1b]133;A\x07");
      expect(t.session.info().programStatus).toMatchObject({ active: false, state: "done" });
      t.output("\x1b]133;"); t.output("C\x07");
      expect(t.session.info()).not.toHaveProperty("programStatus");
    } finally { t.close(); }
  });
  it("answers split probes once from the owner and publishes reports without counting user input",()=>{
    const t=setup();
    try {
      t.output("\x1b]750");t.output("1;?\x1b\\");
      expect(t.write.mock.calls).toEqual([[PROGRAM_STATUS_QUERY_REPLY]]);
      expect(t.session.lastInputSeq).toBe(0);
      t.output("\x1b]7501;state=blocked:kind=question:app=pi\x07");
      expect(t.session.info()).toMatchObject({programStatus:{state:"blocked",kind:"question",app:"pi",active:true}});
      t.output("\x1b]133;A\x07");
      expect(t.session.info()).not.toHaveProperty("programStatus");
    }finally{t.close();}
  });
  it("never answers history replay or restores a stale program report",()=>{
    const t=setup(); const snapshot=t.session.snapshot();t.close();
    snapshot.snapshotAnsi="\x1b]7501;?\x07\x1b]7501;state=working:app=pi\x07";
    const restored=setup(snapshot);
    try{expect(restored.write).not.toHaveBeenCalled();expect(restored.session.info()).not.toHaveProperty("programStatus");}
    finally{restored.close();}
  });
});

it("pushes status transitions and clears, while deduplicating ordinary output and progress", () => {
  const t = setup();
  try {
    t.output("\x1b]7501;state=working:app=pi\x07");
    for (let n = 0; n < 100; n++) t.output(`text\x1b]7501;state=working:app=pi:progress=${n}\x07`);
    expect(t.onProgramStatus).toHaveBeenCalledTimes(1);
    t.output("\x1b]7501;state=blocked:kind=permission:app=pi\x07");
    expect(t.onProgramStatus).toHaveBeenLastCalledWith(expect.objectContaining({ state: "blocked", kind: "permission" }));
    t.output("\x1b]7501;state=done:app=pi\x07");
    t.output("\x1b]133;C\x07");
    expect(t.onProgramStatus).toHaveBeenCalledTimes(4);
    expect(t.onProgramStatus).toHaveBeenLastCalledWith(undefined);
  } finally { t.close(); }
});
