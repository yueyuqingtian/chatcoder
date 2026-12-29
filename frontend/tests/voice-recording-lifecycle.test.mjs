import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { loadPureTS } from "./load-pure-ts.mjs";

const { startContinuousVoiceRecorder } = await loadPureTS("core/voiceRecorder.ts");
const read = (path) => readFileSync(new URL("../src/" + path, import.meta.url), "utf8");

test("cancel while microphone permission is pending stops the late stream before AudioContext setup", async () => {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  const windowDescriptor = Object.getOwnPropertyDescriptor(globalThis, "window");
  let resolveMedia;
  let stopped = 0;
  let createdContexts = 0;
  try {
    Object.defineProperty(globalThis, "navigator", {
      configurable: true,
      value: { mediaDevices: { getUserMedia: () => new Promise((resolve) => { resolveMedia = resolve; }) } },
    });
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: { AudioContext: class { constructor() { createdContexts += 1; } } },
    });
    const controller = new AbortController();
    const recording = startContinuousVoiceRecorder({ signal: controller.signal, onUtterance: () => assert.fail("cancelled audio emitted") });
    controller.abort();
    resolveMedia({ getTracks: () => [{ stop: () => { stopped += 1; } }] });
    await assert.rejects(recording, { name: "AbortError" });
    assert.equal(stopped, 1);
    assert.equal(createdContexts, 0);
  } finally {
    if (descriptor) Object.defineProperty(globalThis, "navigator", descriptor);
    else delete globalThis.navigator;
    if (windowDescriptor) Object.defineProperty(globalThis, "window", windowDescriptor);
    else delete globalThis.window;
  }
});

test("startup is reserved before status/permission awaits and both transports dispose stale handles", () => {
  const component = read("features/session/VoiceInputControl.vue");
  const begin = component.slice(component.indexOf("async function beginRecording"), component.indexOf("async function onMicClick"));
  assert.match(begin, /state\.value !== "idle"\) return;/);
  assert.ok(begin.indexOf('state.value = "starting"') < begin.indexOf("await voiceApi.status"));
  assert.match(begin, /if \(!isCurrent\(run\)\) \{\s*streaming\?\.cancel\(\);/);
  assert.match(begin, /if \(!isCurrent\(run\)\) \{\s*continuous\.cancel\(\);/);
  assert.match(component, /currentRun = null;\s*if \(run\) \{\s*run\.controller\.abort\(\);/);
  assert.match(component, /watch\(\(\) => props\.sessionId,/);
  assert.match(component, /disposed = true;\s*cancelRecording\(\)/);
  const streaming = read("core/voiceStreamClient.ts");
  assert.match(streaming, /openReadySocket\(url, 900, signal\)/);
  assert.match(streaming, /await navigator\.mediaDevices\.getUserMedia\([\s\S]*?\}\);\s*signal\?\.throwIfAborted\(\);/);
  assert.match(streaming, /await ctx\.audioWorklet\.addModule\(blobUrl\);[\s\S]*?signal\?\.throwIfAborted\(\);/);
});
