import test from "node:test";import assert from "node:assert/strict";import {createRequire} from "node:module";import {readFileSync} from "node:fs";
const require=createRequire(new URL("../../client/package.json",import.meta.url)),src=readFileSync(new URL("../src/native-inspector/sideDraftBuffer.ts",import.meta.url),"utf8");
const js=require("esbuild").transformSync(src,{loader:"ts",format:"esm"}).code;
const {sideDraftBuffer}=await import("data:text/javascript;base64,"+Buffer.from(js).toString("base64"));
test("相同工作台重挂才恢复；不同会话、不同工作台、未验身份互不通用",()=>{
 const workstation={},a=sideDraftBuffer(workstation),b=sideDraftBuffer({});a.edit("p1-parent1-child101","A");a.edit("p1-parent2-child102","B");a.edit(undefined,"X");
 assert.equal(sideDraftBuffer(workstation).read("p1-parent1-child101").text,"A");assert.equal(a.read("p1-parent2-child102").text,"B");assert.equal(a.read(undefined),undefined);assert.equal(b.read("p1-parent1-child101"),undefined);
});
test("迟到回执只清发送时那个版本，即使新一版文字相同也保留",()=>{
 const a=sideDraftBuffer({});a.edit("p-a","一样");const sent=a.read("p-a");a.edit("p-a","一样");a.settled("p-a",sent);assert.equal(a.read("p-a").text,"一样");
 a.edit("p-b","B");a.settled("p-a",a.read("p-a"));assert.equal(a.read("p-a"),undefined);assert.equal(a.read("p-b").text,"B");a.forget("p-b");assert.equal(a.read("p-b"),undefined);
});
