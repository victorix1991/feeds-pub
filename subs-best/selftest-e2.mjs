import { buildBest, parseScores, isDetour } from "./build.mjs";
let pass=0,fail=0; const ok=(n,c)=>{c?pass++:fail++;console.log(c?"PASS":"FAIL",n)};
const src=(items)=>({success:true,data:{updatedAt:"2026-12-20T19:00:00+08:00",items}});
const cand=(line,ip,speed=1,latency=50)=>({line,ip,speed,latency,checkedAt:"2026-12-20T19:00:00+08:00"});
const base=[cand("CU","104.17.1.1"),cand("CM","104.17.2.1")];
const scores=(map,ageMin=1)=>parseScores({updatedAt:new Date(Date.now()-ageMin*60000).toISOString(),ips:map},Date.now());
// 1 score排序胜speed
let items=buildBest(src([cand("CT","104.16.1.1",99),cand("CT","104.16.1.2",0.1),...base]),{scores:scores({"104.16.1.1":{score:1500,colo:["FRA"]},"104.16.1.2":{score:900,colo:["SIN"]}})});
ok("score排序+FRA滤",items[0].ip==="104.16.1.2");
// 2 全绕路不滤
items=buildBest(src([cand("CT","104.16.1.1"),cand("CT","104.16.1.2"),...base]),{scores:scores({"104.16.1.1":{score:1500,colo:["FRA"]},"104.16.1.2":{score:1400,colo:["AMS"]}})});
ok("全绕路保可用取低分",items[0].ip==="104.16.1.2");
// 3 回差第一轮保留
const prev=[{label:"电信",ip:"104.16.1.1"}];
items=buildBest(src([cand("CT","104.16.1.1"),cand("CT","104.16.1.2"),...base]),{scores:scores({"104.16.1.1":{score:1000,colo:["LAX"]},"104.16.1.2":{score:800,colo:["LAX"]}}),prevItems:prev});
ok("回差1轮保留",items[0].ip==="104.16.1.1"&&items.state["电信"].wins===1);
// 4 回差第二轮换
items=buildBest(src([cand("CT","104.16.1.1"),cand("CT","104.16.1.2"),...base]),{scores:scores({"104.16.1.1":{score:1000,colo:["LAX"]},"104.16.1.2":{score:800,colo:["LAX"]}}),prevItems:prev,prevState:{"电信":{challenger:"104.16.1.2",wins:1}}});
ok("回差2轮换",items[0].ip==="104.16.1.2");
// 5 胜幅不够保留
items=buildBest(src([cand("CT","104.16.1.1"),cand("CT","104.16.1.2"),...base]),{scores:scores({"104.16.1.1":{score:1000,colo:["LAX"]},"104.16.1.2":{score:950,colo:["LAX"]}}),prevItems:prev});
ok("胜幅不够保留",items[0].ip==="104.16.1.1"&&!items.state["电信"]);
// 6 scores过期退speed
const stale=scores({"104.16.1.2":{score:100,colo:["LAX"]}},30);
ok("过期判定",!stale.ok);
items=buildBest(src([cand("CT","104.16.1.1",99),cand("CT","104.16.1.2",0.1),...base]),{scores:stale});
ok("过期退speed",items[0].ip==="104.16.1.1");
// 7 无评分候选退colo/speed不崩
items=buildBest(src([cand("CT","104.16.1.1",99),...base]),{scores:scores({"104.16.9.9":{score:100,colo:["LAX"]}})});
ok("无交集退回",items[0].ip==="104.16.1.1");
ok("isDetour混合不滤",!isDetour(["FRA","LAX"])&&isDetour(["FRA","AMS"]));
console.log(`pass=${pass} fail=${fail}`); process.exit(fail?1:0);
