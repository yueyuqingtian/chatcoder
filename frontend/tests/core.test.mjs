import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import assert from "node:assert/strict";

const require = createRequire(new URL("../../client/package.json", import.meta.url));
const { transformSync } = require("esbuild");

async function load(name) {
  const raw = readFileSync(new URL("../src/core/" + name + ".ts", import.meta.url), "utf8");
  const js = transformSync(raw, { loader: "ts", format: "esm", target: "es2022" }).code;
  return import("data:text/javascript;base64," + Buffer.from(js).toString("base64"));
}

const { WebKernel, Slots } = await load("slots");
const { solveLayout } = await load("layout");
const { readingCursor } = await load("readingCursor");

test("偏好不因尺寸降级而改变；极窄时使用抽屉，右侧不盖住最小中栏", () => {
  for (let w = 320; w <= 3840; w++) {
    for (const left of [0, 240, 380, 640]) for (const right of [160, 340, 950, 4000]) {
      for (const hidden of [true, false]) for (const shown of [true, false]) for (const full of [true, false]) {
        const f = solveLayout(w, left, right, hidden, shown, full);
        assert.ok(f.left >= 0 && f.left <= w);
        if (!shown) assert.equal(f.right, 0);
        assert.equal(f.full, shown && full);
        assert.equal(f.toolDrawer, shown && !full && w < 724);
        if (f.toolDrawer) assert.ok(f.right <= w - 32 && f.navDrawer);
        if (shown && !f.full && !f.toolDrawer) {
          assert.ok(f.right >= 280);
          const dockedLeft = hidden || f.navDrawer ? 0 : f.left;
          assert.ok(w - dockedLeft - f.right - 24 >= f.reserve);
          assert.equal(f.navDrawer, w < 964);
        }
        if (w < 718) assert.equal(f.compact, true);
      }
    }
  }
});

test("游标隔离：同一个焦点不重复广播，解除订阅无残留", () => {
  const c = readingCursor();
  const states = [];
  const stop = c.subscribe(() => states.push(c.read()));
  c.move(1); c.move(1); c.move(2); stop(); c.move(0);
  assert.deepEqual(states, [1, 2]);
  assert.equal(c.read(), 0);
});

test("槽位优先级、同标识遮盖和卸载回退", () => {
  const s = new Slots();
  for (const kind of ["single","list","keyed","chain","hoc"]) s.declare(kind, kind);
  for (const slot of ["single","list","keyed"]) {
    s.register({ slot, id:"a", key:"route", component: 1, priority: 20 });
    const off = s.register({ slot, id:"a", key:"route", component: 2, priority: 5 });
    assert.equal(s.component(slot, "route"), 2);
    assert.equal(s.resolve(slot).length, 1);
    off(); off(); assert.equal(s.component(slot, "route"), 1);
  }
  s.register({slot:"chain", id:"skip", select:()=>null, component:0});
  s.register({slot:"chain", id:"zero", select:()=>0, component:3});
  assert.equal(s.component("chain"), 3);
  s.register({slot:"hoc", id:"target", key:"main", order:-1, component:c=>"a("+c+")"});
  s.register({slot:"hoc", id:"inner", order:0, component:c=>"b("+c+")"});
  assert.equal(s.wrap("hoc", "other", "x"), "b(x)");
  assert.equal(s.wrap("hoc", "main", "x"), "a(b(x))");
});

function client(name, activate, deps = []) {
  return {
    manifest: {name, exports: {"./client":"./index.js"}, dsh:{client:{platform:"web", inject:deps}}},
    activate,
  };
}

test("依赖拓扑与撤销，未手动登记的项也随所属模块卸载", () => {
  const app = new WebKernel({});
  const log = [];
  const stop = app.boot([
    client("use", ({ slots, effect })=>{
      slots.register({slot:"a", id:"user", component:"ok"});
      effect(()=>log.push("stop-use"));
      log.push("use");
    }, ["offer"]),
    client("offer", ({ slots, effect })=>{
      slots.declare("a", "single");
      effect(()=>log.push("stop-offer"));
      log.push("offer");
    }),
  ]);
  assert.equal(app.slots.component("a"), "ok");
  app.unmount("offer"); stop();
  assert.equal(app.slots.component("a"), undefined);
  assert.deepEqual(log, ["offer","use","stop-use","stop-offer"]);
  assert.throws(()=>app.boot([client("x", ()=>{}, ["y"]),client("y", ()=>{}, ["x"])]));
});

test("激活失败收回本轮，已有插件不受影响；非法路径拒绝", () => {
  const app = new WebKernel({});
  app.slots.declare("a", "single");
  app.slots.register({slot:"a", id:"original", component:"ok", priority:5});
  const bad = client("broken", ({slots})=>{
    slots.register({slot:"a", id:"broken", component:"bad"});
    throw new Error("模拟失败");
  });
  assert.throws(()=>app.boot([bad]));
  assert.equal(app.slots.component("a"),"ok");
  bad.manifest.exports["./client"]="../outside";
  assert.throws(()=>app.boot([bad]), /声明无效/);
});

test("延迟声明、默认注入与每次出现独立工厂", () => {
  const s = new Slots();
  const off = s.inject("queue", ()=>s.register({slot:"queue", id:"deferred", component:"ready"}));
  const unbind = s.declare("queue","single");
  assert.equal(s.component("queue"),"ready");
  unbind();
  s.declare("queue","single");
  assert.equal(s.component("queue"),"ready"); off();
  assert.equal(s.component("queue"),undefined);
  const remove = s.registerFactory("editor", options=>({options,id:Symbol()}));
  assert.notEqual(s.renderFactorySlot("editor",{}).id,s.renderFactorySlot("editor",{}).id);
  remove();
  assert.throws(()=>s.renderFactorySlot("editor",{}));
});

test("DSH 清单只识别元信息；仅链接对象身份匹配的本地代码", async () => {
  const { DISPLAY_SLOT, SETTINGS_MODULE, inspectDsh, reviewedLinker } = await load("dsh");
  const pkg = {
    name: "@chatcoder/display-card",
    exports: { "./client": { default: "./lib/client.js", types: "./types/client.d.ts" } },
    dsh: { client: { platform: "web", inject: [SETTINGS_MODULE] } },
  };
  assert.equal(inspectDsh({name:"test"}).state,"host-only");
  assert.equal(inspectDsh({name:"test",dsh:{client:{platform:"native"}}}).state,"unsupported");
  assert.equal(inspectDsh(pkg).state,"web");
  for (const x of ["./../a.js","https://other/a.js",null,"./a%20/b.js","./lib/a.js?foo","./client.css"])
    assert.equal(inspectDsh({...pkg,exports:{"./client":x}}).state,"invalid");
  const calls = [], react = {};
  const addon = { manifest: pkg, factory(req) {
    assert.equal(req("react"),react);
    assert.throws(()=>req("unavailable"), /未提供/);
    calls.push("factory");
    return { inject: ["slots"], apply(ctx, cfg) {
      assert.deepEqual(cfg,{});
      assert.throws(()=>ctx.slots.inject("unrelated",()=>{}));
      ctx.slots.inject(DISPLAY_SLOT,()=>ctx.slots.register({name:DISPLAY_SLOT,id:"test"},"ok"));
      return ()=>{calls.push("dispose");};
    } };
  } };
  const link = reviewedLinker([addon]);
  assert.throws(()=>link({...addon}),/未审核/);
  const local = link(addon);
  assert.deepEqual(calls,[]);
  const kernel = new WebKernel({react});
  assert.throws(()=>kernel.boot([local]), /缺失/);
  assert.deepEqual(calls,[]);
  const group = client(SETTINGS_MODULE,({slots})=>slots.declare(DISPLAY_SLOT,"list"));
  const old = kernel.boot([local,group]);
  assert.equal(kernel.slots.component(DISPLAY_SLOT),"ok");
  kernel.unmount(SETTINGS_MODULE);
  assert.deepEqual(calls,["factory","dispose"]);
  assert.equal(kernel.slots.resolve(DISPLAY_SLOT).length,0);
  const stop = kernel.boot([group,local]);
  old();
  assert.equal(kernel.slots.resolve(DISPLAY_SLOT).length,1);
  stop();
  stop();
  assert.deepEqual(calls,["factory","dispose","factory","dispose"]);
  const failed = client("@chatcoder/failed",()=>{throw new Error("fixture: stop");}, [pkg.name]);
  assert.throws(()=>kernel.boot([group,local,failed]),/fixture: stop/);
  assert.deepEqual(calls,["factory","dispose","factory","dispose","factory","dispose"]);
  assert.equal(kernel.slots.resolve(DISPLAY_SLOT).length,0);
});

test("列表排序独立于遮盖优先级，精确 hoc 覆盖通配符；失败实例不能再注册", () => {
  const app = new WebKernel({});
  const s = app.slots;
  s.declare("list","list"); s.declare("stack","hoc");
  for (const [id,priority] of [["a",100],["b",5]])
    s.register({slot:"list", id, component:id, priority});
  assert.deepEqual(s.resolve("list").map(e=>e.id),["a","b"]);
  s.register({slot:"stack",id:"x",component:"wildcard",priority:1});
  s.register({slot:"stack",id:"x",key:"page",component:"exact",priority:100});
  assert.equal(s.component("stack","page"),"exact");
  assert.equal(s.component("stack","other"),"wildcard");
  let register;
  assert.throws(()=>app.boot([client("broken",({slots})=>{ register=slots.register; throw new Error("失败"); })]));
  assert.throws(()=>register({slot:"list",id:"late",component:1}),/已卸载/);
});

test("阅读窗口只挂可见区，前插、字号变化和删除均不越界", async () => {
  const { restoreTop, windowRange } = await load("transcript");
  const list = Array.from({length: 30000}, (_, i) => ({id: "t" + i}));
  const expanded = [{id:"old1"},{id:"old2"},...list];
  assert.equal(restoreTop(list, expanded, 201 * 120 + 8, 120, 120), 203 * 120 + 8);
  assert.equal(restoreTop(expanded, list, 203 * 120 + 8, 120, 135), 201 * 135 + 8);
  assert.equal(restoreTop(expanded, list, 12, 120, 135), 12);
  for (let i = 0; i <= list.length; i += 3) {
    const r = windowRange(list.length, 120, i * 120, 769);
    assert.ok(r.start >= 0 && r.end <= list.length && r.end >= r.start);
    assert.ok(r.end - r.start <= 13);
  }
  assert.deepEqual(windowRange(0,120,80,800), {start:0,end:0,total:0});
});

test("补全目录兼容旧服务，剔除所有未请求内容并保留受支持图标", async () => {
  const { menuProjection } = await load("../../../client/src/api/client.menu");
  const basic = { id: 1, name: "docs", is_active: true, display_name: "说明", description: null };
  const meta = { market_icon_url: "https://assets.example/mark.svg" };
  const full = { ...basic, meta: { ...meta, extra: {} }, tools: ["list"], content: "long", env: { EXAMPLE: 1 } };
  const copy = structuredClone(full);
  assert.deepEqual(menuProjection([full]), [{ ...basic, meta }]);
  assert.deepEqual(full, copy);
  for (const metadata of [undefined, null, { market_icon_url: "file:///offline.svg" }])
    assert.deepEqual(menuProjection([{...basic,meta:metadata}]), [{ ...basic, meta:null }]);
});

const { knownClean, ChangeReads } = await load("../../../client/src/store/changeReads");

test("只有整个已结束轮组都没有写盘记录才可省略请求", () => {
  const row = { id:1, session_id:2, status:"completed", has_write_records:false };
  const group = [row, {...row,id:2}];
  assert.equal(knownClean(group,2,[1,2]),true);
  assert.equal(knownClean(group,2,[1,3]),false);
  assert.equal(knownClean(group,3,[1]),false);
  assert.equal(knownClean(group,2,[]),false);
  for (const change of [{inherited:true},{status:"running"},{has_write_records:true},
                        {has_write_records:null},{has_write_records:undefined}]) {
    assert.equal(knownClean([row,{...row,id:2,...change}],2,[1,2]),false);
  }
});

test("变更读按会话分离，同轮并发合并、错开读取组、合并突发刷新，故障不阻塞", async () => {
  const q = new ChangeReads(3);
  const total = [], order = [];
  let inFlight = 0, peak = 0;
  const job = name => async () => {
    peak=Math.max(peak,++inFlight);
    order.push(name);
    await new Promise(resolve=>setTimeout(resolve,4));
    inFlight--;
    if(name==="fail") throw new Error("模拟错误");
  };
  for(let i=1;i<=20;i++) total.push(q.request(1,i,String(i),"warm",job("warm-"+i)));
  for(let i=0;i<10;i++) total.push(q.request(1,1,"1","visible",job("duplicate")));
  total.push(q.request(1,2,"2,9","visible",job("group")));
  total.push(q.request(2,1,"1","live",job("fail")));
  for(let i=0;i<50;i++) total.push(q.request(3,10,"10","live",job("burst"+i)));
  await Promise.all(total);
  assert.equal(order.length,22);
  assert.deepEqual(order.slice(0,4),["fail","burst49","warm-1","group"]);
  assert.equal(peak,3);
  assert.equal(inFlight,0);
});

test("离开仅终止旧会话历史读，保留实时事件；写入撤销过时读",async()=>{
  const q=new ChangeReads(1);
  const log=[];
  const checkpoint = async signal => {
    log.push("active");
    await new Promise(resolve=>signal.addEventListener("abort",resolve,{once:true}));
    log.push("cancelled");
  };
  const first=q.request(1,1,"1","warm",checkpoint);
  await new Promise(ok=>setTimeout(ok,0));
  const rest=[
    q.request(1,2,"2","visible",async()=>log.push("old")),
    q.request(1,3,"3","live",async()=>log.push("event")),
    q.request(2,4,"4","warm",async()=>log.push("new")),
  ];
  q.leave(1);
  await Promise.all([first,...rest]);
  assert.deepEqual(log,["active","cancelled","event","new"]);
  const stale=q.request(2,9,"9","live",checkpoint);
  await new Promise(ok=>setTimeout(ok,0));
  q.invalidate(2,9);
  await stale;
  assert.deepEqual(log.slice(-2),["active","cancelled"]);
});

test("补全目录短暂复用，配置写入、过期与取消不会把旧响应交回", async () => {
  const { displayCache, changedMenu } = await load("../../../client/src/api/client.menu");
  let count=0;
  const read=displayCache(async()=>++count,1000);
  assert.equal(await read(),1);
  assert.equal(await read(),1);
  assert.equal(changedMenu("/sessions/1"),false);
  assert.equal(await read(),1);
  assert.equal(changedMenu("/mcp-servers/2"),true);
  assert.equal(await read(),2);
  const expired=displayCache(async()=>++count,0);
  assert.equal(await expired(),3); assert.equal(await expired(),4);
  const stale=displayCache(async()=>++count)();
  changedMenu("/plugins/install-dir");
  assert.equal(await stale,6);
  const controller=new AbortController();
  controller.abort();
  await assert.rejects(read(controller.signal), err => err.name==="AbortError");
});

const { groupSessions } = await load("sessionIndex");
test("侧栏分桶：10 万条只读一次项目键，顺序、缺省和工作树不串组", () => {
  let reads = 0;
  const rows = Array.from({ length: 100000 }, (_, i) => ({
    id: i, get project_id() { reads++; return i % 1000; },
  }));
  const groups = groupSessions([...rows, { project_id: null }, { project_id: undefined }]);
  assert.equal(groups.size, 1000);
  assert.equal(reads, 100000);
  for (let i = 0; i < 1000; i++) {
    const list = groups.get(i);
    assert.equal(list.length, 100);
    assert.equal(list[0], rows[i]);
    assert.equal(list.at(-1), rows[i + 99000]);
  }
});

const { isPlainParagraph } = await load("plainText");
test("单段渲染只认无标记的文字，含路径、围栏、公式、表格、转义等必须走原解析器", () => {
  for (const text of ["你好，世界。", "清单 30 已保存", "One paragraph", "预览".repeat(6000)])
    assert.equal(isPlainParagraph(text), true);
  for (const text of ["", "   ", " padded", "end ", "www.example.com", "file.md", "C:\\demo", "部\n分",
    "[label](url)", "**bold**", "a&amp;b", "<em>text", "## 标题", "> 引用", "- []", "1) a",
    "$x$", "中文'代码'", "|项|", "a\tb", "a\n", "长".repeat(12001)])
    assert.equal(isPlainParagraph(text), false, text.slice(0, 40));
});

const { latestMemo } = await load("latestMemo");
test("Git 摘要按工作树隔离；旧请求迟到不能覆盖强制刷新，失效后不返回过期值", async () => {
  let clock = 1, release;
  const cache = latestMemo(4, 2, () => clock);
  const slow = cache.read("P:A", false, () => new Promise(ok => { release = ok; }));
  assert.equal(cache.read("P:A", false, () => assert.fail("并发重复")), slow);
  assert.equal(await cache.read("P:B", false, async () => "b"), "b");
  assert.equal(await cache.read("P:A", true, async () => "new-a"), "new-a");
  release("old-a"); await slow;
  assert.equal(cache.peek("P:A"), "new-a");
  assert.equal(cache.peek("P:B"), "b");
  await cache.read("P:C", true, async () => "c");
  assert.equal(cache.peek("P:B"), undefined);
  clock += 4; assert.equal(cache.peek("P:A"), undefined);
  await assert.rejects(cache.read("P:C", true, async () => { throw Error("中断"); }));
  assert.equal(await cache.read("P:C", false, async () => "ok"), "ok");
});

test("DSH 启动图先核对声明、阶段及依赖，再挂载已审核对象", async () => {
  const { scheduleReviewed } = await load("bootGraph");
  const calls = [];
  const base = client("display", () => calls.push("display"));
  base.manifest.dsh.client.immediately = true;
  const addon = client("addon", () => calls.push("addon"), ["display"]);
  addon.manifest.dsh.client.external = ["display","react"];
  const entries = [
    {id:"display",immediately:true,url:"plugins/display.js",rev:"a"},
    {id:"addon",inject:["display"],external:["display","react"],url:"plugins/addon.js",rev:"b"},
  ];
  const graph = {
    rev:"ab", release:{version:"1",commit:"stable"}, entries,
    batches:[
      {phase:"application",url:entries[1].url,rev:"b",entries:["addon"]},
      {phase:"bootstrap",url:entries[0].url,rev:"a",entries:["display"]},
    ],
  };
  const approved = {
    rev:"ab",release:graph.release,platform:["react"],
    linked:[{...entries[0],plugin:base},{...entries[1],plugin:addon}],
  };
  for (const mutate of [
    x=>x.entries.reverse(), x=>x.entries.push(entries[1]), x=>x.batches.pop(),
    x=>x.release.commit="later", x=>x.entries[1].rev="new", x=>x.entries[0].id="addon",
    x=>x.entries[0].immediately="true", x=>x.entries[0].isolation="script",
    x=>x.entries[1].config={}, x=>x.entries[1].external=["react"], x=>x.entries[1].inject=[],
    x=>x.entries[1].url="https://test.invalid/script.js", x=>x.batches[0].url="//test.invalid/",
    x=>x.batches[1].entries=["missing"], x=>x.batches[1].phase="application",
    x=>x.batches[1].entries.push("display"), x=>x.batches[1].entries=[],
  ]) {
    const changed=structuredClone(graph);
    mutate(changed);
    assert.throws(()=>scheduleReviewed(changed,approved));
  }
  assert.throws(()=>scheduleReviewed(graph,{...approved,platform:[]}), /外部模块/);
  assert.deepEqual(calls,[]);
  const queue=scheduleReviewed(graph,approved);
  assert.equal(queue[0],base);
  assert.equal(queue[1],addon);
  const kernel=new WebKernel({react:{}});
  const stop=kernel.boot(queue);
  assert.deepEqual(calls,["display","addon"]);
  stop();
});

test("富文本冷加载会改变采样中位数；非贴底冻结，贴底一次性发布", async () => {
  const { calibrate } = await load("heights");
  const prev=Object.freeze({turn:325,standalone:140,stream:140,trailing:140});
  const samples={
    turn:[307,307,308,307,1200],standalone:[141,142,140],stream:[30],trailing:[0,NaN,Infinity],
  };
  assert.equal(calibrate(prev,samples,false),prev);
  const next=calibrate(prev,samples,true);
  assert.equal(prev.turn,325);
  assert.deepEqual(next,{...prev,turn:307});
  assert.equal(calibrate(next,samples,true),next);
});

test("检查对象和历史数组都能展示，不完整快照目录不能当空目录或用于清理", async () => {
  const { diagnostics, cleanupMessage, withoutCheckpointInventory }=await load("diagnostics");
  const checks={git:{ok:true,detail:"正常"},sqlite:{ok:false},runtime:{ok:"false"},shell:null};
  const valid={workspace:"D:/demo",file_count:6,size_mb:0.4,orphan_count:1};
  const current=diagnostics({checks,checkpoints:[valid]});
  assert.equal(current.checkpointInventory,"available");
  assert.equal(current.passed,1);
  assert.equal(current.rows.length,4);
  assert.equal(current.snapshots.length,1);
  assert.equal(current.files,6);
  assert.equal(current.megabytes,0.4);
  assert.equal(diagnostics({checks,checkpoints:[]}).checkpointInventory,"available");
  assert.equal(diagnostics({checks:{},checkpoints:[valid]}).checkpointInventory,"unavailable");
  assert.equal(diagnostics({checks:[{name:"git",ok:"true"}],checkpoints:[valid]}).checkpointInventory,"unavailable");
  assert.equal(diagnostics({checks:{git:{ok:false}},checkpoints:[valid]}).checkpointInventory,"available");
  const exactPaths=["D:\\Demo Folder\\","/tmp/A","/tmp/a","\\\\host\\share\\demo"];
  const accepted=diagnostics({checks,checkpoints:exactPaths.map(workspace=>({...valid,workspace}))});
  assert.deepEqual(accepted.snapshots.map(row=>row.workspace),exactPaths);
  for(const envelope of [
    {checkpoint_inventory:"unavailable",checkpoints:[]},
    {checkpoint_inventory:"unavailable",checkpoints:[valid]},
    {checkpoint_inventory:"unknown",checkpoints:[valid]},
    {checkpoint_inventory:null,checkpoints:[valid]},
    {checkpoints:[valid,{...valid,workspace:"   "}]},
    ...["relative/file","D:relative","D:/a/../outside","/tmp/./else","d:\\DEMO\\","D:/demo/"]
      .map(workspace=>({checkpoints:[valid,{...valid,workspace}]})),
    {checkpoints:[{...valid,workspace:"//host/share/demo"},{...valid,workspace:"\\\\HOST\\SHARE\\Demo\\"}]},
    {checkpoints:[null,valid]},
    {checkpoints:[valid,{...valid,orphan_count:9}]},
    {checkpoints:[valid,valid]},
    {},
  ]){
    const partial=diagnostics({checks,...envelope});
    assert.equal(partial.checkpointInventory,"unavailable");
    assert.deepEqual(partial.rows,current.rows);
    assert.deepEqual(partial.snapshots,[]);
  }
  assert.deepEqual(withoutCheckpointInventory(current),diagnostics({checks}));
  assert.deepEqual(diagnostics({checks:[{name:"git",ok:true,detail:"正常"}]}).rows,[current.rows[0]]);
  assert.equal(diagnostics({checks:[]}).passed,0);
  assert.match(cleanupMessage({ok:true,results:[{kept:5}]},30),/5 个.*30 天/);
  assert.match(cleanupMessage({ok:true,results:[{deleted:1},{deleted:2}]}),/3 个/);
  assert.throws(()=>cleanupMessage({ok:false,results:[]}));
});

test("规则编辑在输入时捕获路径，异步网络严格串行，失败草稿可重试", async () => {
  const { writeQueue, draftBuffer, bySource } = await load("rules");
  const writes = [];
  let unblock, pending = true;
  const queue = writeQueue(async patch => {
    writes.push(patch);
    if (writes.length===1) await new Promise(resolve => { unblock = resolve; });
    if (patch.workdir_rules === "重试" && pending) { pending=false; throw new Error("合成失败"); }
    return {};
  });
  const drafts = draftBuffer(queue.save);
  drafts.edit("workdir_rules","旧","A");
  drafts.edit("workdir_rules","甲","A");
  const a=drafts.flush();
  drafts.edit("workdir_rules","乙","B");
  const b=drafts.flush();
  await Promise.resolve();
  assert.deepEqual(writes,[{project_path:"A", workdir_rules:"甲"}]);
  unblock();
  assert.ok(await a && await b);
  assert.equal(drafts.dirty,false);
  assert.deepEqual(writes[1],{project_path:"B",workdir_rules:"乙"});
  drafts.edit("workdir_rules","重试","A");
  assert.equal(await drafts.flush(),false);
  assert.ok(drafts.dirty);
  assert.equal(await drafts.flush(true),true);
  assert.equal(drafts.dirty,false);
  assert.throws(()=>drafts.edit("workdir_rules","未绑定"));
  await assert.rejects(queue.save({workdir_rules:"未绑定"}));
  assert.equal(writes.length,4);
  const order=bySource([{source:"1"},{source:"2"}],[{source:"1",path:"错",exists:false},{source:"2",path:"对"}]);
  assert.deepEqual(order.map(row=>row.files),[["对"],[]]);
});

test("索引进度只替换命中行，扫描、解析和终态不混淆", async () => {
  const { patchProgress, progressText, resolveSearchTarget }=await load("indexLibrary");
  const a={workspace:"D:/one",enabled:false,files:3,symbols:9,status:"off",progress:0};
  const b={...a,workspace:"D:/two",enabled:true};
  assert.equal(resolveSearchTarget(a.workspace,[a,b],a.workspace),b.workspace);
  assert.equal(patchProgress([a,b],{workspace:"unknown",status:"scanning"}),null);
  const live=patchProgress([a,b],{workspace:b.workspace,status:"scanning",files_scanned:11,progress:2});
  assert.equal(live.items[0],a);
  assert.equal(live.settled,false);
  assert.match(progressText(live.items[1]),/发现 11/);
  const parsing=patchProgress(live.items,{workspace:b.workspace,status:"parsing",files_scanned:8,files_total:11});
  assert.match(progressText(parsing.items[1]),/8 .*11/);
  const done=patchProgress(live.items,{workspace:b.workspace,status:"ready",files:11,progress:111});
  assert.equal(done.settled,true);
  assert.equal(done.items[1].progress,100);
  assert.equal(done.items[1].files,11);
  assert.equal(b.files,3);
});

test("七类触发频率、模板复用与旧校验响应隔离", async () => {
  const { editSchedule, buildCron, taskInput, templates }=await load("schedule");
  const expressions=["* * * * *","*/10 * * * *","5 * * * *","10 15 * * *",
    "0 9 * * 1,2,3,4,5","0 9 10 * *","0 9 1 10 *"];
  for(const cron of expressions){
    const form=editSchedule(null,{name:" 测试 ",cron,prompt:" 保留空格 "},7);
    assert.equal(buildCron(form),cron);
    const ok={valid:true,next_run_at:"2028-01-03T01:00:00Z"};
    assert.equal(taskInput(form,"过期",ok),null);
    assert.equal(taskInput(form,cron,{...ok,never_fires:true}),null);
    assert.equal(taskInput(form,cron,{...ok,next_run_at:null}),null);
    assert.deepEqual(taskInput(form,cron,ok),{name:"测试",prompt:" 保留空格 ",missed_policy:"skip",cron});
  }
  const all=templates.flatMap(group=>group.items);
  assert.equal(all.length,7);
  for(const entry of all)assert.ok(buildCron(editSchedule(null,entry,1)));
});

test("Vue 结构化正文只接受保守的普通标题、单行段落与紧列表", async () => {
  const { outlineBlocks }=await load("plainText");
  const valid = outlineBlocks("# 今日进展\n\nA B 成功。\n\n- 甲\n- 乙\n\n1. 一\n2. 二");
  assert.deepEqual(valid.map(row=>row.tag),["h1","p","ul","ol"]);
  assert.deepEqual(valid.at(-1).items,["一","二"]);
  for (const raw of [
    "# 头\n\n- x\n\n- y", "文字\n下一行", "## 标题\n\n$公式$", "说明\n\n[标签](链接)",
    "说明\n\n本地 C:/path", "说明\n\n1. 正常\n3. 跳号", "# 标题\n\n<code>文本</code>",
    "## 头\n\n1. [x] 已做", "# 标题\n\n*强调*", "# 标题\n\n\n换行", "前文\n\n# 进展 #",
    "# 题\n\n" + "- 文字\n".repeat(99).trim(), "  前文\n\n标题",
  ]) assert.equal(outlineBlocks(raw),null,raw);
});

test("主题世界键盘可循环，工具卡延迟读合并写、出错保留意图且无自动重试", async () => {
  const {nextWorld,preferenceLane}=await load("appearance");
  assert.equal(nextWorld("graphite","ArrowLeft"),"sakura");
  assert.equal(nextWorld("sakura","ArrowRight"),"graphite");
  assert.equal(nextWorld("breeze","End"),"sakura");
  assert.equal(nextWorld("breeze","Home"),"graphite");
  assert.equal(nextWorld("tide","Escape"),null);
  let reads=0, unblock, flush;
  const applied=[],writes=[],statuses=[];
  const lane=preferenceLane({
    read:async()=>{reads++;if(reads===1)throw Error("offline");return new Promise(resolve=>unblock=resolve);},
    apply:(remote,pending)=>applied.push([remote,pending]),
    write: async body => { writes.push(body); if(writes.length===1)return new Promise((_,reject)=>flush=reject); },
    status:s=>statuses.push(s),
  });
  await lane.start();
  assert.equal(statuses.at(-1),"failed");
  assert.equal(reads,1);
  const ready=lane.start();
  lane.request({form:"expanded"});
  lane.request({sections:{git:false}});
  assert.equal(writes.length,0);
  unblock({other:true});
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(reads,2);
  assert.deepEqual(applied,[[{other:true},{form:"expanded",sections:{git:false}}]]);
  assert.equal(writes.length,1);
  lane.request({sections:{workflow:false,git:true}});
  lane.request({form:"capsule"});
  assert.equal(writes.length,1);
  flush(Error("offline"));
  await ready;
  assert.equal(statuses.at(-1),"failed");
  await lane.start();
  await lane.start();
  assert.equal(statuses.at(-1),"idle");
  assert.deepEqual(writes,[{form:"expanded",sections:{git:false}},{form:"capsule",sections:{git:true,workflow:false}}]);
  assert.equal(reads,2);
});

test("根尺寸源合并同帧更新，按布局语义而非原始像素刷新，解绑后丢弃延迟回调", async () => {
  const { widthSource,layoutSnapshot }=await load("layout");
  let observe, listened, raf, removed=false, detached=false, count=0;
  const env={window:globalThis.window,document:globalThis.document,ResizeObserver:globalThis.ResizeObserver,
    requestAnimationFrame:globalThis.requestAnimationFrame,cancelAnimationFrame:globalThis.cancelAnimationFrame};
  try {
    globalThis.window={innerWidth:1700};
    globalThis.document={addEventListener(k,f){listened=f;},removeEventListener(k,f){removed=listened===f;}};
    globalThis.ResizeObserver=class {constructor(f){observe=f;}observe(){}disconnect(){detached=true;}};
    globalThis.requestAnimationFrame=f=>{assert.equal(raf,undefined);raf=f;return 92;};
    globalThis.cancelAnimationFrame=id=>{assert.equal(id,92);raf=undefined;};
    const flush=()=>{const f=raf;raf=undefined;f();};
    const root={clientWidth:1380};
    const feed=widthSource(root);
    const snapshot=layoutSnapshot(feed.value,256,400,false,true,false,false);
    const before=snapshot();
    const stop=feed.subscribe(()=>{count++;});
    const send=width=>observe([{contentRect:{width}}]);
    send(1250);send(1384);flush();
    assert.equal(feed.value(),1384);
    assert.equal(count,1);
    assert.strictEqual(before,snapshot());
    send(717);flush();
    assert.equal(snapshot().compact,true);
    assert.equal(snapshot().fits,false);
    root.clientWidth=0;send(0);flush();
    assert.equal(feed.value(),717);
    root.clientWidth=1640;listened();flush();
    assert.equal(snapshot().fits,true);
    assert.equal(snapshot().right,400);
    send(720);
    const late=raf;
    stop();late();send(900);
    assert.equal(count,3);
    assert.equal(raf,undefined);
    assert.ok(removed&&detached);
  } finally {
    for(const [key,value] of Object.entries(env)) {
      if(value===undefined) delete globalThis[key]; else globalThis[key]=value;
    }
  }
});

test("归档：同编号分域、关联去重、刷新后的确认范围、恢复限并发", async()=>{
  const {archiveRows,archivePlan,released,restoreRows}=await load("archive");
  const state={projects:[
    {id:7,archived:true,path:"D:\\demo\\branch",name:""},
    {id:9,parent_project_id:7,archived:false,path:"D:/demo/tree",name:"关联"},
  ],sessions:[
    {id:7,title:"独立归档",status:"archived",project_id:null},
    {id:8,title:"旧",status:"archived",project_id:7},
    {id:10,title:"活跃",status:"active",project_id:9},
    {id:12,title:"其他",status:"active",project_id:null},
  ]};
  const rows=archiveRows(state,x=>x);
  const plan=archivePlan(state,rows);
  assert.equal(rows[0].title,"branch");
  assert.deepEqual(rows.map(row=>row.key),["p7","s7","s8"]);
  assert.deepEqual(plan.ids,{project_ids:[7],session_ids:[7,8]});
  assert.deepEqual([plan.projects,plan.linked,plan.sessions,plan.active],[2,1,3,1]);
  state.sessions.reverse();
  assert.equal(archivePlan(state,rows).signature,plan.signature);
  state.sessions[1].title="改名";
  assert.notEqual(archivePlan(state,rows).signature,plan.signature);
  state.sessions[1].workflow_running=true;
  assert.throws(()=>archivePlan(state,rows),/运行/);
  state.projects[0].archived=false;
  assert.throws(()=>archivePlan(state,rows),/恢复/);
  assert.throws(()=>archivePlan(state,Array.from({length:5001},(_,id)=>({id}))),/5000/);
  assert.equal(released(1024*1024)," · 释放 1 MB");
  let pending=0,peak=0;
  const failed=await restoreRows(Array.from({length:51},(_,key)=>({key})),async({key})=>{
    peak=Math.max(peak,++pending);
    await new Promise(r=>setImmediate(r));
    pending--;
    if(key===11)throw Error("模拟失败");
  });
  assert.equal(peak,3);
  assert.deepEqual([...failed],[11]);
});

test("用量日期补点、按模型合并其余、小时与热力图不受 UTC 切日影响",async()=>{
  const {criteria,trend,calendar}=await load("usage");
  const now=new Date(2026,0,2,3,30);
  assert.deepEqual(criteria("month","S",null,now),{start:"2026-01-01",end:"2026-01-02",provider:"S"});
  assert.deepEqual(criteria("today","",null,now),{days:1});
  assert.equal(criteria("custom","",null,now),null);
  assert.equal(criteria("custom","",[NaN,Date.now()],now),null);
  assert.equal(criteria("custom","",[now.getTime()+1,now.getTime()],now),null);
  const models=Array.from({length:8},(_,i)=>({key:i===0?"__proto__":String(i),display_name:"合成 "+i}));
  const stats={by_model:models,range:{start:"2025-12-31",end:"2026-01-02"},
    daily:[{date:"2026-01-02",tokens:16,calls:2}],
    daily_by_model:models.map(({key})=>({date:"2026-01-02",key,tokens:2}))};
  const days=trend(stats,now);
  assert.deepEqual(days.keys,["2025-12-31","2026-01-01","2026-01-02"]);
  assert.deepEqual(days.tokens,[0,0,16]);
  assert.deepEqual(days.callSpark,[0,0,2]);
  assert.equal(days.groups.length,6);
  assert.deepEqual(days.groups.at(-1).values,[0,0,6]);
  assert.deepEqual(days.groups[0].values,[0,0,2]);
  const hourly=Array.from({length:24},(_,hour)=>({hour,tokens:hour,calls:hour}));
  const today=trend({...stats,hourly},now);
  assert.equal(today.keys.length,24);
  assert.deepEqual(today.tokenSpark,[0,1,2,3]);
  const weeks=calendar(stats.daily,"weekly",now);
  assert.equal(weeks.length,53);
  assert.equal(weeks.at(-1).tokens,16);
  assert.equal(calendar(stats.daily,"cum",now).at(-1).tokens,16);
  assert.ok(calendar(stats.daily,"daily",now).length>=365);
  assert.deepEqual(trend({...stats,range:{start:"2024-01-01",end:"9999-12-31"}},now).keys,["2026-01-02"]);
});

const { autosave, combine, serialWrites, patchOf, parseIntervals, validInterval }=await load("general");
test("常规只交增量；恢复词表用 null、批量与重试边界可逆",()=>{
  assert.deepEqual(patchOf({enhanced_search:false},["A"]),{enhanced_search:false});
  assert.deepEqual(patchOf({auto_compact_threshold_ratio:0.65000001,context_sanitize_keywords:["A"]},["A"]),
    {auto_compact_threshold_ratio:.65,context_sanitize_keywords:null});
  assert.deepEqual(combine(["One"],"one; Two, 三； 三",null),["One","Two","三"]);
  assert.throws(()=>combine(["One","Two"],"two",0));
  assert.throws(()=>combine(Array(200).fill("x"),"y",null));
  const tags=parseIntervals("10，20； 20、0 ");
  assert.deepEqual(tags,["10","20","20","0"]);
  assert.ok(validInterval(tags));
  for(const invalid of [["1.5"],["3601"],["-1"],Array(21).fill("2")])assert.ok(!validInterval(invalid));
});
test("防抖窗口卸载也保存；慢写后只交其间的新值且写不重叠", async()=>{
  const writes=[],states=[];
  let resume;
  const queue=serialWrites(async p=>{
    writes.push(p);
    if(writes.length===1)await new Promise(resolve=>{resume=resolve;});
  });
  const editor=autosave(queue.save,s=>states.push(s),500);
  editor.edit({enhanced_search:true});
  editor.edit({enhanced_search:false});
  const initial=editor.flush();
  await Promise.resolve();
  editor.edit({show_message_search:true});
  editor.edit({show_message_search:false});
  assert.equal(writes.length,1);
  const done=editor.close();
  resume();
  assert.ok(await done&&await initial);
  await queue.after();
  assert.deepEqual(writes,[{enhanced_search:false},{show_message_search:false}]);
  assert.equal(states.at(-1),"saved");
  assert.ok(!editor.dirty);
});
test("写失败不自动重试，不覆盖新的待存值，手动重试才重发",async()=>{
  let reject;
  const writes=[];
  const editor=autosave(async p=>{
    writes.push(p);
    if(writes.length===1)await new Promise((_,err)=>{reject=err;});
  },()=>{},1);
  editor.edit({enhanced_search:false});
  const done=editor.flush();
  editor.edit({enhanced_search:true});
  reject(Error("合成失败"));
  assert.equal(await done,false);
  editor.edit({show_message_search:true});
  await new Promise(resolve=>setTimeout(resolve,10));
  assert.equal(await editor.close(),false);
  assert.equal(writes.length,1);
  assert.ok(await editor.flush());
  assert.deepEqual(writes.at(-1),{enhanced_search:true,show_message_search:true});
});
