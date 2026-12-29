import assert from "node:assert/strict";
import {test} from "node:test";
import {loadPureTS} from "./load-pure-ts.mjs";

const {commandSessionLabel} = await loadPureTS("core/commandSessionLabel.ts");
test("untitled tasks keep their localized alias and restore the historic #ID", () => {
  for (const title of [undefined, null, "", " \t "]) {
    const row = {id: 42, title};
    for (const query of ["", "#42", "#4", "会话 #42", "未命名"]) {
      assert.equal(commandSessionLabel(row, query, false), "会话 #42");
    }
    for (const query of ["", "#42", "session #42", "untitled"]) {
      assert.equal(commandSessionLabel(row, query, true), "Session #42");
    }
    assert.equal(commandSessionLabel(row, "#24", false), undefined);
  }
});
test("named tasks keep exact display and only match their real title", () => {
  const row = {id: 42, title: " Révision: #57 "};
  assert.equal(commandSessionLabel(row, "révision", true), row.title);
  assert.equal(commandSessionLabel(row, "#57", false), row.title);
  assert.equal(commandSessionLabel(row, "#42", false), undefined);
  assert.equal(commandSessionLabel(row, "untitled", true), undefined);
});
test("a missing or unsafe ID cannot fabricate a fallback reference", () => {
  for (const id of [0, -42, 4.2, NaN, Number.MAX_SAFE_INTEGER + 1]) {
    assert.equal(commandSessionLabel({id}, "未命名", false), "未命名");
    assert.equal(commandSessionLabel({id}, "#", false), undefined);
  }
});
