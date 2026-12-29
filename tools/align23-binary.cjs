"use strict";
// plan-align23-1 核验本次构建的可执行文件，避免把旧目录中的统计当成本批覆盖率。
const { execFileSync } = require("node:child_process");
const { createHash } = require("node:crypto");
const { readFileSync, realpathSync } = require("node:fs");
const { strict: assert } = require("node:assert");
const { coverage, verify } = require("./native-contract-gate.cjs");
const binary = realpathSync.native(process.argv[2]);
const sha = createHash("sha256").update(readFileSync(binary)).digest("hex");
assert.equal(sha,process.argv[3]?.toLowerCase());
const registry = JSON.parse(execFileSync(binary,["--routes"],{encoding:"utf8",windowsHide:true,timeout:15000}));
const report = coverage(registry,sha);
verify(report,binary);
console.log(JSON.stringify({sha256:sha,legacyHTTP:report.legacyHTTP,legacyWS:report.legacyWS,
  retired:report.retired.length,additional:report.extensions.length-1}));
