import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const srcRoot = path.resolve(here, "../src");
const component = fs.readFileSync(path.join(srcRoot, "native-stream/NativePendingDecision.vue"), "utf8");

test("question card title uses NTooltip only when truncated with scrollable wrapped content", () => {
  assert.match(
    component,
    /<NTooltip[\s\S]*?ref="titleTip"[\s\S]*?placement="top-start"[\s\S]*?scrollable[\s\S]*?:get-disabled="isTitleTipDisabled"[\s\S]*?:style="titleTipStyle"[\s\S]*?:content-style="titleTipContentStyle"[\s\S]*?@update:show="[^"]*"[\s\S]*?<template #trigger>\s*<span ref="titleEl" class="question-wizard-title-text">\{\{at\.label\}\}<\/span>\s*<\/template>\s*\{\{at\.label\}\}\s*<\/NTooltip>/,
  );
  assert.match(
    component,
    /el\.scrollHeight > el\.clientHeight \+ 1 \|\| el\.scrollWidth > el\.clientWidth \+ 1/,
  );
  assert.match(component, /!titleTipOpen\.value && !isTitleTruncated\(\)/);
  assert.match(component, /whiteSpace:\s*"pre-wrap"/);
  assert.match(component, /overflowWrap:\s*"anywhere"/);
  assert.match(component, /maxWidth:\s*"min\(640px, calc\(100vw - 32px\)\)"/);
  assert.match(component, /maxHeight:\s*"min\(45vh, 360px\)"/);
});

test("question title tooltip resets on question switch and closes on Escape", () => {
  const atDecl = component.indexOf("const at = computed(() => items.value[step.value]);");
  const tipWatch = component.indexOf("watch([step, () => current.value.id, () => at.value?.label], closeTitleTip);");
  assert.ok(atDecl >= 0 && tipWatch > atDecl, "tooltip watcher must be registered after `at` is initialized");
  assert.match(
    component,
    /if \(e\.key === "Escape" && titleTipOpen\.value && !e\.defaultPrevented && !e\.isComposing\)/,
  );
  assert.doesNotMatch(component, /\btitle="/);
});
