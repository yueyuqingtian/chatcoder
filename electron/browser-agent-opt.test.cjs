"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");

const AGENT_PATH = path.join(__dirname, "browser-agent.cjs");
const src = [AGENT_PATH,path.join(__dirname,"browser-agent-input.cjs")].map(p=>fs.readFileSync(p,"utf8")).join("\n");

test("browser-agent.cjs marks notDispatched before input dispatch and propagates it via IPC", () => {
  assert.match(src, /e\.notDispatched\s*=\s*true/);
  assert.match(src, /err\.notDispatched\s*=\s*true/);
  assert.match(src, /notDispatched:\s*!!\s*\(err\s*&&\s*err\.notDispatched\s*===\s*true\)/);
  assert.match(src, /return\s*\{\s*dispatched:\s*true\s*\}/);
});

test("browser-agent.cjs uses single Input.insertText for plain ASCII unless key_events=true", () => {
  assert.match(src, /const wantKeyEvents = a\.key_events === true/);
  assert.match(src, /else if \(isAscii\)\s*\{\s*dispatched = true;\s*await withTimeout\(cdp\(st, "Input\.insertText"/);
  assert.doesNotMatch(src, /const isShortAscii\s*=\s*str\.length\s*<=\s*60/);
});

test("browser-agent.cjs checks editable state before clear and reports value_mismatch", () => {
  assert.match(src, /const editable = await frame\.executeJavaScript/);
  assert.match(src, /await editableNow\(true\)/);
  assert.match(src, /vInfo\.value_mismatch !== false[\s\S]*return \{typed:[\s\S]*if \(a\.submit\)/);
  assert.doesNotMatch(src,/desc\.set\.call\(el, want\)/);
});

test("browser-agent.cjs rejects ambiguous duplicate iframe matching and emits frame_id", () => {
  assert.match(src, /const nameHits = frames\.filter/);
  assert.match(src, /const exactHits = frames\.filter/);
  assert.match(src, /const frameId = String\(f\.frameToken \|\| `\$\{f\.processId \|\| 0\}_\$\{f\.routingId \|\| 0\}`\)/);
  assert.match(src, /frame_id:\s*frameId/);
});
