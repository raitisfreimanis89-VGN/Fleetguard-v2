// The real FleetGuard page and the real samsara functions on an in-memory
// database with made-up drivers. Nothing reaches Supabase, Samsara or a phone.
// "view" is a dispatcher who may read the Safety Log (migration 042).
//   node supabase/tests/samsara/preview-server.mjs   ->  http://localhost:4353/?as=admin|disp|view&now=2027-02-03
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { db, texts, bot, query, webhook, inbox, poll, samsara } from "./fake-backend.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const PORT = +process.env.PORT || 4353;
const TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".png": "image/png", ".svg": "image/svg+xml", ".json": "application/json", ".webp": "image/webp" };

// Stands in for js/supabase.min.js: records the calls and replays them on the server.
const CLIENT = `(()=>{
  // ?now=2027-02-03 shows the page as on that day.
  const now=new URLSearchParams(location.search).get("now");
  if(now){ const D=Date, shift=+new D(now+"T18:00:00Z")-D.now(); window.Date=class extends D{ constructor(...x){ x.length?super(...x):super(D.now()+shift); } static now(){ return D.now()+shift; } }; }
  const as=new URLSearchParams(location.search).get('as')||'admin';
  const user={id:as,email:as+'@example.test'};
  const post=(u,b,h)=>fetch(u,{method:'POST',headers:{'Content-Type':'application/json',...h},body:JSON.stringify(b)});
  const from=t=>{const calls=[];const p=new Proxy(function(){},{get:(_,k)=>k==='then'?(ok,bad)=>post('/fake/query',{as,t,calls}).then(r=>r.json()).then(ok,bad):(...a)=>{calls.push([k,a]);return p;}});return p;};
  window.supabase={createClient:()=>({from,
    rpc:async n=>n==='is_safety_viewer'?{data:as==='view',error:null}:n==='safety_ranking'?from('safety_events').select('*'):{data:null,error:{message:'fake'}},
    storage:{from:()=>({createSignedUrl:async()=>({data:null,error:{message:'fake'}})})},
    functions:{invoke:async(n,o)=>{const r=await post('/fake/fn/'+n,o.body,{Authorization:'Bearer '+as});return r.ok?{data:await r.json(),error:null}:{data:null,error:{message:'http',context:r}};}},
    auth:{getSession:async()=>({data:{session:{user,access_token:as}}}),getUser:async()=>({data:{user}}),onAuthStateChange:()=>({data:{subscription:{unsubscribe(){}}}}),signOut:async()=>({error:null})}})};
})();`;
const ADMIN_ONLY = new Set(["progress_weeks", "coach_weeks", "coach_marks", "samsara_inbox", "safety_text_templates", "safety_events", "sms_notifications", "driver_phones"]);
const read = async (req) => { let s = ""; for await (const c of req) s += c; return s; };
const send = (res, status, body, type = "application/json") => { res.writeHead(status, { "Content-Type": type, "Cache-Control": "no-store" }); res.end(body); };

http.createServer(async (req, res) => {
  try {
    const p = decodeURIComponent(req.url.split("?")[0]);
    if (p === "/fake/query") {
      const { as, t, calls } = JSON.parse(await read(req));
      if (t === "samsara_config") return send(res, 200, JSON.stringify({ data: null, error: { message: "permission denied" } }));
      if (ADMIN_ONLY.has(t) && as !== "admin" && !(as === "view" && t === "safety_events")) return send(res, 200, JSON.stringify({ data: [], error: null }));
      let q = query(t);
      for (const [k, a] of calls) if (typeof q[k] === "function") q = q[k](...a);
      return send(res, 200, JSON.stringify(await q));
    }
    if (p === "/fake/samsara") { Object.assign(samsara, JSON.parse(await read(req))); return send(res, 200, "{}"); }
    if (p === "/fake/state") return send(res, 200, JSON.stringify({ texts, db }, null, 1));
    if (p === "/fake/bot") { const b = JSON.parse(await read(req)); bot.fail = b.failOn ? (n) => n === b.failOn : null; bot.delay = b.delay ?? 0; return send(res, 200, "{}"); }
    const fn = /^\/fake\/fn\/(samsara-inbox|samsara-webhook|samsara-poll)$/.exec(p);
    if (fn) {
      const r = await ({ "samsara-inbox": inbox, "samsara-webhook": webhook, "samsara-poll": poll })[fn[1]](new Request("http://x/", { method: req.method, headers: req.headers, body: req.method === "POST" ? await read(req) : undefined }));
      return send(res, r.status, await r.text());
    }
    if (p === "/js/supabase.min.js") return send(res, 200, CLIENT, TYPES[".js"]);
    const f = path.normalize(path.join(ROOT, p === "/" ? "index.html" : p));
    if (!f.startsWith(ROOT + path.sep) || !fs.existsSync(f)) return send(res, 404, "not found", "text/plain");
    send(res, 200, fs.readFileSync(f), TYPES[path.extname(f)] || "application/octet-stream");
  } catch (e) { console.error(e); send(res, 500, JSON.stringify({ error: String(e.message) })); }
}).listen(PORT, "127.0.0.1", () => console.log("Samsara preview on http://localhost:" + PORT));
