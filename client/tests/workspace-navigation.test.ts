/** plan-20261213-pages：npm test -- workspace-navigation */
import assert from "node:assert/strict";
import { nextResult, searchScope, splitResultPath } from "../src/utils/workspaceNavigation";

assert.equal(searchScope(null, null, "project"), "");
assert.equal(searchScope(3, 1, "  "), "");
assert.equal(searchScope(3, null, " file "), searchScope(3, null, "file"));
assert.notEqual(searchScope(3, 2, "file"), searchScope(3, 3, "file"));
assert.notEqual(searchScope(1, 2, "file"), searchScope(3, 2, "file"));
assert.deepEqual(splitResultPath("README.md"), { name: "README.md", dir: "" });
assert.deepEqual(splitResultPath("src\\ui\\test.tsx"), { name: "test.tsx", dir: "src\\ui" });
assert.deepEqual(splitResultPath("src\\ui/工具.tsx"), { name: "工具.tsx", dir: "src\\ui" });
assert.equal(nextResult(0, 0, 1), 0);
assert.equal(nextResult(0, 6, -1), 5);
assert.equal(nextResult(5, 6, 1), 0);
assert.equal(nextResult(0, 6, 1), 1);
assert.equal(nextResult(4, 1, -1), 0);
