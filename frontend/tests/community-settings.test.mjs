import {test} from "node:test";
import {strict as assert} from "node:assert";
import {readFileSync} from "node:fs";
import {createRequire} from "node:module";

const require=createRequire(new URL("../../client/package.json",import.meta.url));
function local(path,deps={}){
  const source=readFileSync(new URL(path,import.meta.url),"utf8");
  const {code}=require("esbuild").transformSync(source,{loader:"ts",format:"cjs",target:"es2022"});
  const module={exports:{}};
  new Function("module","exports","require",code)(module,module.exports,name=>{
    assert.ok(Object.hasOwn(deps,name),"意外依赖："+name);
    return deps[name];
  });
  return module.exports;
}

const { CommunityDesk, validCommunity, asBlocks, blockPage } = local("../src/core/community.ts");
const tick = () => new Promise(done => setImmediate(done));

function fake(overrides = {}) {
  let repo = "example/reading", blocks = { users:["甲","乙"], apps:["目录"] };
  const events = [];
  const host = {
    readRepo: async () => ({ community_repo: repo }),
    saveRepo: async value => { events.push(["repo", value]); return { community_repo: repo = value }; },
    root: async () => "C:/example",
    blocks: async () => blocks,
    unblock: async (kind, keys) => {
      events.push([kind, keys]);
      return blocks = { ...blocks, [kind]: keys };
    },
    ...overrides,
  };
  const desk = new CommunityDesk(host, 10000);
  return { desk, host, events };
}

test("仓库地址留空代表关闭；格式不完整时禁止自动写和跳转", async () => {
  for (const value of ["", "a/b", "novel-1/large_repository", "cc/demo.v2", "https://github.com/a/b.git", "github.com/name/demo"]) assert.ok(validCommunity(value));
  for (const value of ["无斜杠", "a/", "/test", "team/../demo", "team/.", "team/..", "https://example.invalid/test"]) {
    assert.equal(validCommunity(value), false);
  }
  const { desk, events } = fake();
  await desk.readSettings();
  desk.edit("a/");
  desk.hide();
  await tick();
  assert.equal(events.length, 0);
  assert.equal(desk.read().pending, true);
  assert.ok(desk.read().repoError);
  desk.edit("");
  desk.hide();
  await tick();
  assert.deepEqual(events, [["repo",""]]);
});

test("首次读失败不可用空白覆盖现有配置；失败写保稿，无自动重发", async () => {
  const { desk, host, events } = fake({ readRepo: async () => ({}), saveRepo: async () => ({}) });
  await desk.readSettings();
  assert.equal(desk.read().readable, false);
  desk.edit("a/b");
  desk.flush();
  assert.deepEqual(events, []);
  host.readRepo = async () => ({ community_repo: "owner/sample" });
  await desk.readSettings();
  desk.edit("a/b");
  desk.flush();
  await tick();
  assert.equal(desk.read().readable, false);
  assert.equal(desk.read().repo, "a/b");
  await desk.readSettings();
  assert.equal(desk.read().review, true);
  desk.hide();
  assert.equal(desk.read().repo, "a/b");
  desk.discard();
  assert.equal(desk.read().repo, "owner/sample");
  assert.equal(desk.read().pending, false);
});

test("待回执期间仅保留末次选择；切页能补发且绝不并发", async () => {
  const q = Promise.withResolvers();
  const values = [];
  const { desk } = fake({ saveRepo: value => {
    values.push(value);
    return values.length === 1 ? q.promise : Promise.resolve({ community_repo: value });
  } });
  await desk.readSettings();
  desk.edit("a/first");
  desk.flush();
  desk.edit("a/second");
  desk.flush();
  desk.edit("a/third");
  desk.hide();
  assert.deepEqual(values, ["a/first"]);
  q.resolve({ community_repo: "a/first" });
  await tick();
  assert.deepEqual(values, ["a/first","a/third"]);
  assert.equal(desk.read().confirmed, "a/third");
  assert.equal(desk.read().pending, false);
});

test("切回原始值也要等第一笔回执，再保存回原始值", async () => {
  const { desk, events } = fake();
  await desk.readSettings();
  desk.edit("a/test");
  desk.flush();
  desk.edit("example/reading");
  desk.flush();
  await tick();
  assert.deepEqual(events, [["repo","a/test"],["repo","example/reading"]]);
});

test("写入中收到不完整草稿，旧回执不会覆盖文本", async () => {
  const { desk, events } = fake();
  await desk.readSettings();
  desk.edit("a/test");
  desk.flush();
  desk.edit("a/");
  desk.hide();
  await tick();
  assert.equal(desk.read().repo, "a/");
  assert.equal(desk.read().pending, true);
  assert.ok(desk.read().repoError);
  assert.deepEqual(events, [["repo","a/test"]]);
});

test("目录只采用最新回包，未授权入口不执行；只打开已确认的库", async () => {
  const q = Promise.withResolvers(), visits=[];
  const { desk, host } = fake({root: () => q.promise, visit: async path => visits.push(path)});
  const old = desk.readRoot(false);
  host.root = async () => "new";
  await desk.readRoot();
  q.resolve("old");
  await old;
  assert.equal(desk.read().root, "new");
  await desk.readSettings();
  desk.edit("https://github.com/example/test.git");
  await desk.open("visit");
  assert.deepEqual(visits, []);
  desk.flush();
  await tick();
  await desk.open("visit");
  assert.deepEqual(visits, ["example/test"]);
});

test("屏蔽清单不同步即停止写入，另一档未意外改动", async () => {
  const { desk, host, events } = fake();
  desk.toggle(true);
  await tick();
  host.blocks = async () => ({ users:["甲","乙","丙"], apps:["目录"] });
  await desk.remove("users","乙");
  assert.deepEqual(events, []);
  assert.equal(desk.read().blocks.users.length, 3);
  assert.ok(desk.read().blockError);
});

test("解除同一时刻仅可进行一次，送单维列表，不并行改写或提前宣布成功", async () => {
  const { desk, events } = fake();
  desk.toggle(true);
  await tick();
  const wait = desk.remove("users","乙");
  assert.equal(desk.read().unblocking, true);
  assert.equal(desk.read().blockSuccess, false);
  desk.toggle(false);
  await desk.remove("users","甲");
  await wait;
  assert.deepEqual(events, [["users", ["甲"]]]);
  assert.deepEqual(desk.read().blocks, {users:["甲"], apps:["目录"]});
  assert.equal(desk.read().blockSuccess, true);
});

test("回执缺失、重复、未解除都不能当成确认", async () => {
  for (const bad of [[],{},null,{users:[""],apps:[]},{users:["甲","甲"],apps:[]},{users:["甲"],apps:[123]}]) {
    assert.equal(asBlocks(bad),null);
  }
  const { desk } = fake({unblock: async () => ({users:["甲","乙"], apps:[]})});
  desk.toggle(true);
  await tick();
  await desk.remove("users","甲");
  assert.equal(desk.read().blockSuccess,false);
  assert.equal(desk.read().blocks,null);
  assert.ok(desk.read().blockError);
});

test("两万项屏蔽表输出受限，尾页减少后页码收回", () => {
  const rows = Array.from({length:20000}, (_,i)=>"sample-"+i);
  assert.equal(blockPage(rows,"",2).data.length,24);
  assert.equal(blockPage(rows,"",9999).current,834);
  const hit=blockPage(rows,"SaMPle-19",970);
  assert.equal(hit.current,hit.pages);
  assert.ok(hit.total>1000 && hit.data.every(x=>x.startsWith("sample-19")));
});
