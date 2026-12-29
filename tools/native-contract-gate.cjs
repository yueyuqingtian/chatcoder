"use strict";
// plan-align23-1 退役集合由历史契约确定，不能由二进制恰好漏注册的接口反推。
const fs=require("node:fs");
const path=require("node:path");
const {createHash}=require("node:crypto");
const retainedPatch="PATCH /api/exec-policy/{rule_id}";
const extra=[
  "PUT /api/settings/collaboration-cli",
  "GET /api/collaboration/capabilities",
  "GET /api/collaboration/teams",
  "POST /api/collaboration/teams",
  "GET /api/collaboration/teams/{team_id}",
  "PATCH /api/collaboration/teams/{team_id}",
  "DELETE /api/collaboration/teams/{team_id}",
  "GET /api/collaboration/rooms/{room_id}/events",
  "POST /api/collaboration/rooms/{room_id}/handoff/preview",
  "POST /api/collaboration/rooms/{room_id}/rounds/{round_id}/continue",

  "GET /api/turns/{turn_id}/changes/saved-call",
  "GET /api/turns/sessions/{session_id}/subsession-history",
  // plan-core4-1228：新安装包须实际注册手动压缩，旧版接口基线保持不变。
  "POST /api/sessions/{session_id}/compact",
  "POST /api/batch",
  "POST /api/projects/worktrees/{worktree_project_id}/merge/file-readonly",
  "GET /api/audio/stt-status",
  "POST /api/audio/transcribe",
  "POST /api/audio/refine",
  "POST /api/audio/models/download",
  "POST /api/audio/models/cancel",
  "POST /api/audio/models/select",
  "DELETE /api/audio/models/{tier}",
  "WS /ws/audio/stream",
  "GET /api/desktop/models/status",
  "POST /api/desktop/models/download",
  "POST /api/desktop/models/cancel",
  "POST /api/desktop/models/select",
  "POST /api/desktop/models/stop",
  "DELETE /api/desktop/models/{tier}",
];
function exact(actual,expected,label){
  if(!Array.isArray(actual)||new Set(actual).size!==actual.length)throw Error(label+" 缺失或出现重复项");
  const missing=expected.filter(key=>!actual.includes(key));
  const stray=actual.filter(key=>!expected.includes(key));
  if(missing.length||stray.length)throw Error(label+" 不一致，缺少 "+missing.join("、")+"，意外出现 "+stray.join("、"));
}
function baseline(){
  const rows=fs.readFileSync(path.resolve(__dirname,"../server-rs/contracts.tsv"),"utf8").trim().split(/\r?\n/).slice(1)
    .map(line=>line.split("\t").slice(0,2).join(" "));
  const retired=rows.filter(k=>k.split(" ")[1].startsWith("/api/debug/"));
  const active=rows.filter(k=>!retired.includes(k));
  if(new Set(rows).size!==406||rows.length!==406||retired.length!==34||active.filter(x=>x.startsWith("WS ")).length!==4
    ||rows.includes(retainedPatch))throw Error("历史契约基准变化，请同步核验最新老版清单");
  return {active,retired,extensions:[retainedPatch,...extra]};
}
const keys=rows=>rows.map(({method,path})=>method+" "+path);
function coverage(registry,sha256){
  const b=baseline();
  if(registry.engine!=="rust"||registry.reference!==406||registry.registered!==b.active.length)throw Error("Rust 注册表计数异常");
  exact(keys(registry.routes),b.active,"保留路由");
  exact(keys(registry.extensions),b.extensions,"显式扩展");
  if(registry.missing!==undefined){
    exact(keys(registry.missing),b.retired,"退役路由");
    if(registry.missing.some(r=>r.retired!==true))throw Error("存在未登记的缺失路由");
  }
  return {reference:registry.reference,registered:registry.registered,registeredHTTP:368,registeredWS:4,
    legacyHTTP:369,legacyWS:4,retained:[...b.active,retainedPatch].sort(),extensions:registry.extensions,
    pending:[...b.retired].sort(),retired:[...b.retired].sort(),sha256};
}
function verify(detail,exe){
  const b=baseline();
  if(detail.reference!==406||detail.registered!==372||detail.registeredHTTP!==368||detail.registeredWS!==4||
      detail.legacyHTTP!==369||detail.legacyWS!==4)throw Error("注册覆盖清单缺少最新保留接口");
  exact(detail.pending,b.retired,"历史退役路由");
  exact(detail.retired,b.retired,"退役清单");
  exact(detail.retained,[...b.active,retainedPatch],"最新保留接口");
  exact(keys(detail.extensions),b.extensions,"显式扩展");
  if(createHash("sha256").update(fs.readFileSync(exe)).digest("hex")!==detail.sha256)throw Error("后端程序与覆盖清单不匹配");
}
module.exports={coverage,verify,baseline};
