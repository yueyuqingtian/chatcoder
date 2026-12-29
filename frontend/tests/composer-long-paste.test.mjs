import assert from "node:assert/strict";
import test from "node:test";
import { createLongPasteAttachment, isLongPasteAttachment, longPlainClipboard, planLongPaste, restoreBeforeLongPaste } from "../src/features/session/composerLongPaste.ts";

const clip = (text, other = {}) => ({ types: ["text/plain"], files: [],
  items: [{ kind: "string", type: "text/plain" }], getData: () => text, ...other });
const nonce = "0e224907-4e58-4a39-8dfb-1c4baef22d5f";

test("legacy thresholds, CRLF as one newline, pure text only", () => {
  assert.equal(longPlainClipboard(clip("x".repeat(9999))), undefined);
  const width = "x".repeat(10000);
  assert.equal(longPlainClipboard(clip(width)), width);
  const utf16 = "\u{1f600}".repeat(5000);
  assert.equal(longPlainClipboard(clip(utf16)), utf16);
  assert.equal(longPlainClipboard(clip("w\r\n".repeat(198) + "x")), undefined);
  const lines = "w\r\n".repeat(197) + "x\r" + "y\n" + "z";
  assert.equal(longPlainClipboard(clip(lines)), lines);
  for (const extra of [{ types:["text/html","text/plain"] }, { types:["text/uri-list"] },
    { files:[{}] }, { items:[{ kind:"file", type:"text/plain" }] },
    { getData(){ throw new Error("clipboard unavailable"); } }])
    assert.equal(longPlainClipboard(clip(width, extra)), undefined);
});

test("reject a lossy surrogate and bound bytes before offering candidate text staging", () => {
  assert.equal(longPlainClipboard(clip("x".repeat(9999) + "\ud800")), undefined);
  assert.equal(longPlainClipboard(clip("x".repeat(9999) + "\udc00")), undefined);
  const cap = 64 * 1024;
  assert.equal(longPlainClipboard(clip("\u4f60".repeat(Math.floor(cap/3)+1))), undefined);
  assert.equal(longPlainClipboard(clip("a".repeat(cap-1) + "\u00e9")), undefined);
});

test("only untouched insertion restores; attachment preserves the original CRLF", async () => {
  const raw = "\u6807\u9898\r\n" + "x".repeat(10000);
  const plan = planLongPaste("left selected right", 5, 13, raw);
  assert.equal(plan.pasted, "left \u6807\u9898\n" + "x".repeat(10000) + " right");
  assert.equal(restoreBeforeLongPaste(plan, plan.pasted + " draft"), undefined);
  assert.equal(restoreBeforeLongPaste(plan, plan.pasted), "left selected right");
  assert.equal(planLongPaste("short", 5, 6, raw), undefined);
  assert.equal(planLongPaste("x", -1, 1, raw), undefined);
  const normalized = raw.replace(/\r\n/g, "\n");
  assert.equal(planLongPaste(normalized, 0, normalized.length, raw), undefined);
  const f = createLongPasteAttachment(plan, nonce);
  assert.equal(f.name, "pasted-text-" + nonce + ".txt");
  assert.equal(await f.text(), raw);
  assert.equal(createLongPasteAttachment(plan, "../../outside.txt"), undefined);
});

test("only the generated, UTF-8, size-bounded TXT file is eligible for the existing local staging branch", () => {
  const plan = planLongPaste("", 0, 0, "a".repeat(65536));
  const file = createLongPasteAttachment(plan, nonce);
  assert.equal(file.size, 65536);
  assert.equal(isLongPasteAttachment(file), true);
  assert.equal(isLongPasteAttachment({name:file.name,size:65537,type:file.type}), false);
  assert.equal(isLongPasteAttachment({name:"../" + file.name,size:file.size,type:file.type}), false);
  assert.equal(isLongPasteAttachment({name:file.name,size:file.size,type:"text/html"}), false);
});

test("official isolated and pending-handshake modes gate attach/upload and MiniChat binds single-use input/draft/session ticket", async () => {
  const { readFileSync } = await import("node:fs");
  const { loadPureTS } = await import("./load-pure-ts.mjs");
  const { attachmentCapability } = await loadPureTS("native/profile.ts");
  assert.equal(attachmentCapability({ profileState: "pending", profile: undefined }), "unknown");
  assert.equal(attachmentCapability({ profileState: "failed", profile: { isolated: true, protocols: [], git: false, checkModels: false, textUploads: false } }), "unknown");
  assert.equal(attachmentCapability({ profileState: "ready", profile: undefined }), "ordinary");
  assert.equal(attachmentCapability({ profileState: "ready", profile: { isolated: true, protocols: [], git: false, checkModels: false, textUploads: false } }), "isolated-disabled");
  assert.equal(attachmentCapability({ profileState: "ready", profile: { isolated: true, protocols: [], git: false, checkModels: false, textUploads: true } }), "isolated-text");

  const read = (p) => readFileSync(new URL(p, import.meta.url), "utf8");
  const longPasteHook = read("../src/features/session/useComposerLongPaste.ts");
  const composer = read("../src/features/session/Composer.vue");
  const mini = read("../src/features/inspector/MiniChat.vue");
  const side = read("../src/native-inspector/side.ts");
  const host = read("../src/native/host.ts");
  const conv = read("../src/native/conversation.ts");
  assert.match(host, /profileState:"pending"/);
  assert.match(conv, /const cap=attachmentCapability\(scope\);[\s\S]*if\(cap==="unknown"\)/);
  assert.match(longPasteHook, /if\(port\.canStage&&!port\.canStage\(\)\)\{[\s\S]*?notice\.value="unavailable";\s*return;\s*\}/);
  const labels=read("../src/features/session/composerLabels.ts");
  assert.match(composer,/useComposerLabels\(scope,/);
  assert.match(labels, /attachCap\s*=\s*computed\(\(\)\s*=>\s*attachmentCapability\(scope\)\)/);
  assert.match(labels, /attachmentsAvailable\s*=\s*computed\(\(\)\s*=>\s*attachCap\.value\s*===\s*"ordinary"\s*\|\|\s*attachCap\.value\s*===\s*"isolated-text"\)/);
  assert.match(composer, /:disabled="!attachmentsAvailable(?:\s*\|\|\s*uploading)?"/);
  assert.match(mini, /attachCap\s*=\s*computed\(\(\)\s*=>\s*attachmentCapability\(scope\)\)/);
  assert.match(mini, /ownsMiniOwner/);
  assert.match(mini, /c\.draft\.value\s*===\s*owner\.draft\s*&&\s*c\.draft\.value\.text\s*===\s*owner\.draftText/);
  assert.match(mini, /inputEl\.value\s*===\s*owner\.input/);
  assert.match(mini, /document\.createElement\("input"\)/);
  assert.match(read("../src/features/inspector/SideSession.vue"), /:disabled="blocked\|\|!attachAvailable"/);
  assert.match(side, /p\.scope\.profileState/);
});
