import assert from "node:assert/strict";
import { collabModelOptions } from "../src/components/collaboration/modelOptions";

const base = { efforts: ["high"], default: "high", window: 512000 };
const options = collabModelOptions("chatcoder", [
  { ...base, id: "1", name: "ta3 / deepseek", model_name: "deepseek", provider_name: "ta3", provider_id: 5 },
  { ...base, id: "2", name: "ta3 / glm", model_name: "glm", provider_name: "ta3", provider_id: 5 },
  { ...base, id: "3", name: "ta3 / deepseek", model_name: "deepseek", provider_name: "ta3", provider_id: 8 },
  { ...base, id: "4", name: "workbuddy / Kimi/Max" },
  { ...base, id: "5", name: "local model" },
]);
assert.deepEqual(options.map((o) => o.group?.key), ["id:5", "id:5", "id:8", "name:workbuddy", "name:其他来源"]);
assert.equal(options[0].label, "deepseek (512k)");
assert.equal(options[0].selectedLabel, "ta3 / deepseek (512k)");
assert.equal(options[3].label, "Kimi/Max (512k)");
assert.deepEqual(collabModelOptions("codex", [{ ...base, id: "codex", name: "GPT / Test" }]),
  [{ value: "codex", label: "GPT / Test (512k)" }]);
assert.equal(collabModelOptions("antigravity", [{ ...base, id: "ag", name: "Gemini" }])[0].group, undefined);
console.log("PASS collaboration model provider groups");
