/** plan-20261213-files-unified：仅展示本项目、记录真实且行数完整的变更。 */
import assert from "node:assert/strict";
import { reviewPatch, reviewPaths } from "../src/components/collaboration/fileReview";
import { collectChanges } from "../src/components/collaboration/operations";

const root = "D:/project";
const selected = "src/a.ts";
const body = "@@ -1,2 +1,2 @@\r\n const z = 0;\r\n-1\r\n+2\r\n";
const diff = (name: string) => reviewPatch(selected, "--- " + name + "\n+++ " + name + "\n" + body, root);
assert.equal(diff("d:\\project\\src\\A.ts")?.before, "const z = 0;\n1");
assert.equal(diff("d:/project/src/a.ts")?.after, "const z = 0;\n2");
assert.equal(diff("d:/elsewhere/src/a.ts"), null);
assert.equal(diff("../src/a.ts"), null);
assert.equal(reviewPatch(selected,"--- a/src/A.ts\n+++ b/src/A.ts\n"+body,root)?.after,"const z = 0;\n2");
assert.equal(reviewPatch(selected,"--- a/wrong.ts\n+++ /dev/null\n@@ -1 +0,0 @@\n-before\n",root),null);
assert.equal(reviewPatch(selected,"--- a/src/a.ts\n+++ /dev/null\n@@ -1 +0,0 @@\n-before\n",root)?.deleted,true);
assert.equal(reviewPatch(selected,"--- /dev/null\n+++ b/src/a.ts\n@@ -0,0 +1 @@\n+after\n",root)?.before,"");
assert.equal(reviewPatch(selected,body+"@@ -20 +20 @@\n-3\n+4\n",root)?.after,"const z = 0;\n2\n⋯\n4");
assert.equal(reviewPatch(selected,body+body+"-out\n",root),null);
assert.equal(reviewPatch(selected,body+"--- a/wrong.ts\n+++ b/wrong.ts\n"+body,root),null);
assert.equal(reviewPatch(selected,"@@ -1 +1 @@\n-first\n",root),null);
assert.equal(reviewPatch(selected,"@@ -1 +1 @@\n-x\n+\0",root),null);
assert.deepEqual(reviewPaths(["D:/project/src/A.ts",selected,"docs/a.md","D:/project-2/bar","../x"],selected,root),[selected,"docs/a.md"]);
assert.deepEqual(reviewPaths(["A.ts","a.ts"],"a.ts","/project"),["A.ts","a.ts"]);
const files = collectChanges([], {
  staged: [{ path:"a.ts", code:"A" }, { path:"b.ts", code:"M" }],
  unstaged: [{ path:"b.ts", code:"M" }],
} as Parameters<typeof collectChanges>[1],root);
assert.deepEqual(files.map(f => f.staged),[true,false]);
