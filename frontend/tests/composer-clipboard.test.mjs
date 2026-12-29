import test from "node:test";
import assert from "node:assert/strict";
import { composerClipboardFiles } from "../src/features/session/composerClipboard.ts";

const shot = { name:"screenshot.png", size:20, type:"image/png" };
const fileItem = (file)=>({kind:"file",getAsFile:()=>file});
const transfer=(items=[],files=[],types=["Files"])=>({items,files,types});
test("takes explicit file items or the Windows files fallback, but never both",()=>{
  assert.deepEqual(composerClipboardFiles(transfer([fileItem(shot)],[shot])),[shot]);
  assert.deepEqual(composerClipboardFiles(transfer([fileItem(null)],[shot])),[shot]);
});
test("ordinary or mixed clipboard content stays with the textarea",()=>{
  assert.deepEqual(composerClipboardFiles(transfer([{kind:"string"}],[shot])),[]);
  assert.deepEqual(composerClipboardFiles(transfer([], [shot], ["Files","text/html"])),[]);
  assert.deepEqual(composerClipboardFiles(transfer([], [], ["text/plain"])),[]);
  assert.deepEqual(composerClipboardFiles(transfer([], [shot], ["Files","text/uri-list"])),[]);
});
test("invalid dimensions leave the whole draft and default paste untouched",()=>{
  assert.deepEqual(composerClipboardFiles(transfer([], [shot,{size:0}])),[]);
  assert.deepEqual(composerClipboardFiles(transfer([], [{size:10*1024*1024+1}])),[]);
  assert.equal(composerClipboardFiles(transfer([], [{size:10*1024*1024}])).length,1);
});
