// Native capture and HID are provided by Expo serve-sim (Apache-2.0).
// This child exposes only one selected simulator. No shell, filesystem, device
// boot/shutdown, proxy configuration, clipboard injection or app installation.
const { createServer } = require("node:http");
const { randomBytes } = require("node:crypto");
const { setTimeout: delay } = require("node:timers/promises");
const [addonPath, udid, profile = "default"] = process.argv.slice(2);
if (!/^[A-Fa-f0-9-]{36}$/.test(udid ?? "") || !["default", "relay"].includes(profile)) process.exit(1);
const { SimCapture, SimHID } = require(addonPath);
// The integrity-pinned serve-sim 0.10.2 prebuilt uses a fixed 5s GOP on both
// profiles. The last SimCapture argument is a screen ID, not a GOP setting.
const settings = profile === "relay" ? [5, 0.5, 1280, 15, 800_000] : [10, 0.6, 1600, 30, 3_000_000];
const capture = new SimCapture(udid, ...settings, 0);
const hid = new SimHID(udid);
const token = randomBytes(32).toString("hex");
const streams = new Set();
let lastFrame, description, keyframe, input = Promise.resolve(), stopping = false, touching = false, lastTouch, screenID;
const header = (data, width, height, flags) => {
  const bytes = Buffer.alloc(16);
  bytes.writeUInt32BE(data.length, 0); bytes.writeUInt32BE(flags, 4);
  bytes.writeUInt32BE(width, 8); bytes.writeUInt32BE(height, 12);
  return Buffer.concat([bytes, Buffer.from(data)]);
};
const html = `<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1">
<style>body{margin:0;background:#111;color:white;font:16px system-ui;display:flex;flex-direction:column;height:100dvh}#screen{flex:1;min-height:0;display:flex;justify-content:center;align-items:center;overflow:hidden}canvas,img{max-width:100%;max-height:100%;object-fit:contain;touch-action:none}footer{padding:10px;display:flex;gap:12px;align-items:center}button{font:inherit;padding:10px}#state{font-size:12px}</style>
<div id="screen"><canvas hidden></canvas><img hidden></div><footer><button id="home">主屏幕</button><span id="state">连接画面…</span></footer>
<script>
const canvas=document.querySelector('canvas'), img=document.querySelector('img'), status=document.querySelector('#state');
let target=canvas, queue=[], pumping=false, failed=false;
function send(value){if(failed)return;if(value.type==='move'&&queue.at(-1)?.type==='move')queue[queue.length-1]=value;else queue.push(value);if(queue.length>64){failed=true;queue=[];status.textContent='操作积压，请重新打开预览';return;}void pump();}
async function pump(){if(pumping)return;pumping=true;try{while(queue.length){
  const events=queue.splice(0,32), value=events.length===1?events[0]:{events};
  const r=await fetch('/input',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(value)});
  if(!r.ok)throw Error('操作未送达');
}}catch(e){failed=true;queue=[];status.textContent=e.message;}finally{pumping=false;}}
document.querySelector('#home').onclick=()=>send({button:'home'});
for(const el of [canvas,img]){let pointer;function point(e,type){const r=el.getBoundingClientRect();send({type,x:Math.max(0,Math.min(1,(e.clientX-r.left)/r.width)),y:Math.max(0,Math.min(1,(e.clientY-r.top)/r.height))});}
el.onpointerdown=e=>{if(failed||pointer!==undefined)return;pointer=e.pointerId;el.setPointerCapture(e.pointerId);point(e,'begin');};
el.onpointermove=e=>{if(pointer===e.pointerId)point(e,'move');};el.onpointerup=e=>{if(pointer===e.pointerId){pointer=undefined;point(e,'end');}};el.onpointercancel=el.onpointerup;}
function jpeg(){canvas.hidden=true;img.hidden=false;target=img;img.src='/mjpeg';status.textContent='实时画面 · MJPEG';}
async function video(){if(!window.VideoDecoder){jpeg();return;}
const ctx=canvas.getContext('2d');let ready=false,time=0;
const decoder=new VideoDecoder({output:f=>{if(canvas.width!==f.displayWidth||canvas.height!==f.displayHeight){canvas.width=f.displayWidth;canvas.height=f.displayHeight;}ctx.drawImage(f,0,0);f.close();canvas.hidden=false;status.textContent='实时画面 · H.264';},error:()=>jpeg()});
const response=await fetch('/video'), reader=response.body.getReader();
const header=new Uint8Array(16), view=new DataView(header.buffer);
let headerOffset=0, frame, frameOffset=0, flags;
while(true){const {done,value:chunk}=await reader.read();if(done)break;
for(let offset=0;offset<chunk.length;){
  if(!frame){
    const count=Math.min(header.length-headerOffset,chunk.length-offset);
    header.set(chunk.subarray(offset,offset+count),headerOffset);headerOffset+=count;offset+=count;
    if(headerOffset<header.length)break;
    const length=view.getUint32(0);flags=view.getUint32(4);headerOffset=0;
    if(length>4000000)throw Error('画面数据异常');
    if(length<=chunk.length-offset){frame=chunk.subarray(offset,offset+length);frameOffset=length;offset+=length;}
    else{frame=new Uint8Array(length);frameOffset=0;}
  }
  if(frameOffset<frame.length){
    const count=Math.min(frame.length-frameOffset,chunk.length-offset);
    frame.set(chunk.subarray(offset,offset+count),frameOffset);frameOffset+=count;offset+=count;
    if(frameOffset<frame.length)break;
  }
  const data=frame;frame=undefined;
if(flags&1){if(data.length<4)continue;const codec='avc1.'+Array.from(data.slice(1,4),x=>x.toString(16).padStart(2,'0')).join('');const config={codec,description:data,optimizeForLatency:true};if(!(await VideoDecoder.isConfigSupported(config)).supported){await reader.cancel();jpeg();return;}decoder.configure(config);ready=true;}
else if(ready&&decoder.state==='configured'){if(decoder.decodeQueueSize>8){await reader.cancel();throw Error('画面延迟，请重新打开预览');}decoder.decode(new EncodedVideoChunk({type:flags&2?'key':'delta',timestamp:time+=33333,data}));}
}}throw Error('画面已断开');}
video().catch(e=>{status.textContent=e.message;});
</script>`;
function validInput(event) {
  return event && typeof event === "object" && !Array.isArray(event) && (event.button === "home" || (
    ["begin", "move", "end", "tap"].includes(event.type) && Number.isFinite(event.x) && Number.isFinite(event.y)
    && event.x >= 0 && event.x <= 1 && event.y >= 0 && event.y <= 1));
}
async function touch(type, event, size) {
  // SimHID accepts normalized coordinates, followed by screen dimensions.
  lastTouch = [event.x, event.y, size.width, size.height, 0];
  await hid.touch(type, ...lastTouch);
  touching = type !== "end";
}
const server = createServer(async (req, res) => {
  const url = new URL(req.url, "http://127.0.0.1");
  const authenticated = req.headers.cookie?.split(";").some((c) => c.trim() === `MoshiSimulator=${token}`);
  if (url.pathname === "/" && url.searchParams.get("token") === token) {
    res.setHeader("Set-Cookie", `MoshiSimulator=${token}; Path=/; HttpOnly; SameSite=Strict`);
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("Content-Type", "text/html; charset=utf-8"); res.end(html); return;
  }
  if (!authenticated) { res.writeHead(403); res.end(); return; }
  if (req.method === "GET" && ["/video", "/mjpeg"].includes(url.pathname)) {
    if (streams.size >= 4) { res.writeHead(429); res.end(); return; }
    const codec = url.pathname === "/video" ? 1 : 0;
    res.writeHead(200, { "Content-Type": codec ? "application/octet-stream" : "multipart/x-mixed-replace; boundary=frame",
      "Cache-Control": "no-store", "Connection": "close" });
    res.flushHeaders();
    const stream = { res, codec, waitingForKeyframe: codec === 1 }; streams.add(stream); res.on("close", () => streams.delete(stream));
    if (codec && description) res.write(description);
    if (codec && keyframe) res.write(keyframe);
    if (!codec && lastFrame) res.write(lastFrame);
    return;
  }
  if (req.method !== "POST" || url.pathname !== "/input") { res.writeHead(404); res.end(); return; }
  req.socket.setNoDelay(true);
  try {
    let body = ""; for await (const chunk of req) { body += chunk; if (body.length > 4096) throw Error("oversize"); }
    const value = JSON.parse(body);
    const events = value?.events === undefined ? [value] : value.events;
    if (!Array.isArray(events) || events.length < 1 || events.length > 32 || !events.every(validInput)) throw Error("invalid");
    const operation = input.then(async () => {
      if (stopping) throw Error("stopping");
      const size = await capture.screenSize();
      if (screenID !== (size.screenId ?? 0)) {
        await hid.setScreen(size.screenId ?? 0);
        screenID = size.screenId ?? 0;
      }
      for (const event of events) {
        if (event.button === "home") await hid.button("home");
        else if (event.type === "tap") {
          await touch("begin", event, size);
          await delay(30);
          await touch("end", event, size);
        } else if (event.type === "begin" || touching) await touch(event.type, event, size);
      }
    });
    input = operation.catch(() => {});
    await operation; res.writeHead(204); res.end();
  } catch { res.writeHead(400); res.end("无法发送操作"); }
});
server.keepAliveTimeout = 30_000;
async function stop() {
  if (stopping) return; stopping = true;
  streams.forEach((s) => s.res.destroy()); server.close();
  try {
    await input;
    if (touching && lastTouch) await hid.touch("end", ...lastTouch);
    await capture.stop();
  } finally { process.exit(0); }
}
process.on("SIGTERM", stop); process.on("SIGINT", stop);
// If the parent is killed, no orphan simulator control service is left behind.
const parent = process.ppid;
setInterval(() => { if (process.ppid !== parent || parent === 1) void stop(); }, 5_000).unref();
(async () => {
  await capture.start();
  for (const codec of [0, 1]) await capture.subscribe(codec, async (data, width, height, flags) => {
    // Expo's native AVCC callback includes its own length/type envelope.
    // Our stream has explicit dimensions/flags, so pass only AVC config/NALs.
    const native = Buffer.from(data);
    if (codec && (native.length < 5 || native.readUInt32BE(0) !== native.length - 4)) return;
    const payload = codec ? header(native.subarray(5), width, height, flags) : Buffer.concat([
      Buffer.from(`--frame\r\nContent-Type: image/jpeg\r\nContent-Length: ${data.length}\r\n\r\n`), Buffer.from(data), Buffer.from("\r\n")]);
    if (!codec) lastFrame = payload;
    if (codec && flags & 1) {
      if (!description || !description.equals(payload)) {
        keyframe = undefined;
        for (const stream of streams) if (stream.codec === codec) stream.waitingForKeyframe = true;
      }
      description = payload;
    } else if (codec && flags & 2) keyframe = payload;
    for (const stream of streams) if (stream.codec === codec) {
      if (codec && stream.waitingForKeyframe && !(flags & 1)) {
        if (!(flags & 2)) continue;
        stream.waitingForKeyframe = false;
      }
      // Stop a slow client rather than accumulating frames or dropping H.264
      // delta frames and presenting a corrupted picture.
      if (stream.res.writableLength > 2_000_000) stream.res.destroy();
      else stream.res.write(payload);
    }
  });
  server.listen(0, "127.0.0.1", () => console.log(JSON.stringify({ port: server.address().port, path: `/?token=${token}` })));
})().catch(() => { console.error("Simulator capture unavailable"); process.exit(1); });
