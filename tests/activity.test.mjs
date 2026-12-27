import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { summarize, duration, reportActivity, responseSpeed } from "../src/reports/responseStats.ts";

test("pending chats leave the live list and totals exactly at 60 minutes", () => {
  const now = Date.parse("2026-12-26T12:00:00Z");
  const pending = at => ({ state: "pending", at, ms: null, qty: 1 });
  const recent = pending("2026-12-26T11:50:00Z");
  const almostExpired = pending("2026-12-26T11:00:00.001Z");
  const live = reportActivity([
    recent, pending("2026-12-26T11:00:00Z"), almostExpired, pending("2026-12-26T05:45:00Z"),
  ], now);
  assert.deepEqual(live.rows, [recent, almostExpired]);
  assert.equal(summarize(live.rows).pending, 2);
  assert.equal(live.nextExpiry, now + 1);
  const next = reportActivity(live.rows, live.nextExpiry);
  assert.deepEqual(next.rows, [recent]);
  assert.equal(next.nextExpiry, Date.parse("2026-12-26T12:50:00Z"));
  assert.deepEqual(reportActivity(next.rows, next.nextExpiry), { rows: [], nextExpiry: Infinity });
});

test("expiring waits preserves long response times and unanswered chats at shift end", () => {
  const at = "2026-12-26T09:00:00Z";
  const { rows } = reportActivity([
    { state: "answered", at, ms: 4_000_000, qty: 1 },
    { state: "unanswered", at, ms: null, qty: 1 },
    { state: "pending", at, ms: null, qty: 1 },
  ], Date.parse("2026-12-26T12:00:00Z"));
  const stats = summarize(rows);
  assert.equal(stats.mean, 4_000_000);
  assert.equal(stats.missed, 1);
  assert.equal(stats.pending, 0);
});

test("team ART weights each confirmed response equally across shifts", () => {
  const rows = [10000, 10000, 10000, 90000].map((ms, i) => ({
    employee: i === 3 ? "b" : "a", shift: i === 3 ? "2" : "1",
    state: "answered", ms, qty: 1,
  }));
  assert.equal(summarize(rows).mean, 30000);
  assert.equal(summarize(rows.filter(row => row.employee === "b")).mean, 90000);
  assert.equal(summarize([{state:"answered",ms:0,qty:1}]).mean, 0);
  assert.equal(summarize([{state:"pending",ms:null,qty:1}]).mean, null);
});

test("ART bands respect the thresholds and never score missing data", () => {
  assert.equal(responseSpeed(null), null);
  assert.deepEqual([30000,30001,60000,60001,120000,120001,300000,300001].map(ms => responseSpeed(ms).label),
    ["Excelente","Bueno","Bueno","Regular","Regular","Lento","Lento","Muy lento"]);
});

const source = readFileSync("src-tauri/src/activity.js","utf8");
test("the JS embedded in Rust parses with the activity factory", () => {
  const sessions = readFileSync("src-tauri/src/sessions.rs","utf8");
  const raw = sessions.split("fn capture_script(model_id:")[1].split('r##"')[1].split('"##')[0];
  const js = raw.replaceAll("{{","{").replaceAll("}}","}").replace("{activity}",source)
    .replace("{model_id_json}",'"model"').replace("{creator_id_json}",'"1"')
    .replace("{stay_in_chats}","true").replace("{dark}","false");
  new vm.Script(js);
});

test("only successful local sends supply an author, history and echoes do not", async () => {
  const received = [], callbacks = [];
  const context = {
    window:{__TAURI_INTERNALS__:{invoke:async (_,args)=>{
      if (!args.actor) return "user";
      received.push(...args.events);
      return [];
    }}},
    document:{querySelectorAll:()=>[],addEventListener(){}},
    setInterval(){},setTimeout(f){callbacks.push(f);return callbacks.length;},
    location:{href:"https://onlyfans.com/"}, URL,
  };
  const tracker = vm.runInNewContext("("+source+")",context)("model",m=>m);
  const now = new Date().toISOString();
  const url="/api2/v2/chats/23/messages";
  const incoming={event_type:"message",msg_id:"11",fan_id:"23",from_user_id:"23",activity_time:now,text:"private"};
  tracker.observe([incoming,incoming,{...incoming,msg_id:"12",is_from_creator:true},
    {...incoming,msg_id:"13",automated:true},{...incoming,msg_id:"14",activity_time:null}]);
  tracker.response("GET",url,200,JSON.stringify({list:[incoming]}));
  const body=JSON.stringify({id:12,createdAt:now,text:"private"});
  tracker.response("POST",url,200,body);
  tracker.response("POST",url,200,body);
  tracker.response("POST",url,403,JSON.stringify({id:19,createdAt:now}));
  tracker.response("POST","https://example.com"+url,200,JSON.stringify({id:99,createdAt:now}));
  tracker.response("POST","/api2/v2/posts",201,JSON.stringify({id:15,postedAt:now}));
  callbacks.shift()();
  await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(received.map(e=>[e.id,e.source]),[["11","in"],["12","observed"],["12","sent"],["15","sent"]]);
  assert.ok(!JSON.stringify(received).includes("private"));
});

test("labels use the verified username and never insert it as HTML",async()=>{
  const callbacks = [];
  const host = {
    id:"post-51",matches:s=>s.split(",").includes(".b-post"),getAttribute:()=>null,
    querySelector:s=>s.includes("scope")?host.badge:null,
    getClientRects:()=>[{}],getBoundingClientRect:()=>({top:0,bottom:120}),
    prepend:b=>{host.badge=b;},
  };
  const uncredited = {...host,id:"post-52",prepend(b){this.badge=b;}};
  const message = {...uncredited,id:"message-53",matches:()=>false};
  const context = {
    window:{__TAURI_INTERNALS__:{invoke:async (_,args)=>args.actor ?
      [{kind:"post",id:"51",username:"autor",role:"dropper",time:new Date().toISOString()}]:"user"}},
    document:{querySelectorAll:()=>[host,uncredited,message],createElement:()=>({style:{},dataset:{}}),addEventListener(){}},
    setInterval(){},setTimeout(f){callbacks.push(f);return callbacks.length;},innerHeight:900,
  };
  vm.runInNewContext("("+source+")",context)("model",m=>m);
  callbacks.shift()();
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(host.badge.textContent,"@autor");
  assert.match(host.badge.title,/dropper/);
  assert.equal(host.badge.innerHTML,undefined);
  assert.equal(uncredited.badge,undefined);
  assert.equal(message.badge,undefined);
});

test("response statistics exclude pending, transferred and unanswered waits",()=>{
  const rows=[10000,20000,60000,90000].map(ms=>({state:"answered",ms,qty:1}));
  for(const state of ["unanswered","pending","other","post","script","ppv"]) rows.push({state,ms:null,qty:1});
  assert.deepEqual(summarize(rows),{mean:45000,median:40000,fastest:10000,slowest:90000,
    quick:"50%",sent:2,posts:1,answered:4,pending:1,missed:1,other:1});
  assert.equal(duration(summarize([]).mean),"—");
  assert.equal(duration(90000),"1 min 30 s");
});
