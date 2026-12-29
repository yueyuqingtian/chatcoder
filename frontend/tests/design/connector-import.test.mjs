import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import assert from "node:assert/strict";
const require = createRequire(new URL("../../../client/package.json", import.meta.url));
const { transformSync } = require("esbuild");
const source = readFileSync(new URL("../../src/core/connectorImport.ts", import.meta.url), "utf8");
const js = transformSync(source, { loader: "ts", format: "esm", target: "es2022" }).code;
const { readConnectors } = await import("data:text/javascript;base64," + Buffer.from(js).toString("base64"));

test("两种配置结构都保留次序，导入恒为未启用", () => {
  const sample = {reader:{type:"http",url:"https://example.invalid/reader",is_active:true},
    writer:{transport:"stdio", command:"demo", args:["one","two"],env:{LANG:"zh-CN"}}};
  for (const value of [sample, {mcpServers:sample}]) {
    const checked = readConnectors(JSON.stringify(value));
    assert.equal(checked.ok,true);
    assert.deepEqual(checked.rows.map(v=>[v.name,v.transport,v.is_active]),
      [["reader","http",false],["writer","stdio",false]]);
    assert.equal(checked.rows[0].url,sample.reader.url);
    assert.deepEqual(checked.rows[1].args,sample.writer.args);
    assert.deepEqual(checked.rows[1].env,sample.writer.env);
  }
});

test("结构不合法先整批拒绝，错误文案不回显输入", () => {
  const first={url:"https://example.invalid/demo",type:"http"};
  for(const bad of [null,{},[],{args:42},{args:[null]},{env:["bad"]},{env:{key:2}},{url:42},{type:null,command:[]}]){
    const verdict=readConnectors(JSON.stringify({first,"不应回显":bad}));
    assert.equal(verdict.ok,false);
    assert.ok(!("rows" in verdict));
    assert.doesNotMatch(verdict.error,/不应回显|example\.invalid/);
  }
  for(const bad of ["", "null","[]","{}",'{"mcpServers":null}','{"mcpServers":[]}', '{"不应回显":']){
    const verdict=readConnectors(bad);
    assert.equal(verdict.ok,false);
    assert.doesNotMatch(verdict.error,/不应回显/);
  }
});
