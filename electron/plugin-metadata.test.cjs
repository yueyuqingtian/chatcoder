const fs = require("node:fs/promises");
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const os = require("node:os");
const { scanMetadata } = require("./plugin-metadata.cjs");

test("只展示清单字段；不需要脚本、重复项只取首个、无效清单不影响其余项", async t => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "chatcoder-plugin-qa-"));
  const root = path.join(home, ".chatcoder", "plugins");
  const manifests = [
    {id:"alpha",name:"组件 A",slot:"composer",description:"样例",other:"ignored"},
    {id:"alpha",name:"不重复",slot:"sidebar"},
    {id:"beta",slot:"sidebar",entry:"uninstalled.js"},
    {name:"缺少标识"},
    "{",
    {id:"large",slot:"sidebar",description:"n".repeat(65536)},
  ];
  t.after(async () => {
    for (let j = 0; j < manifests.length; ++j) {
      const folder = path.join(root, String(j));
      await fs.unlink(path.join(folder, "plugin.json"));
      await fs.rmdir(folder);
    }
    for (const folder of [root,path.dirname(root),home]) await fs.rmdir(folder);
  });
  assert.deepEqual(await scanMetadata(home), []);
  for (let j = 0; j < manifests.length; ++j) {
    const dir = path.join(root,String(j));
    await fs.mkdir(dir,{recursive:true});
    const value = manifests[j];
    await fs.writeFile(path.join(dir,"plugin.json"), typeof value === "string" ? value : JSON.stringify(value));
  }
  assert.deepEqual(await scanMetadata(home), [
    {id:"alpha",name:"组件 A",slot:"composer",description:"样例"},
    {id:"beta",name:"beta",slot:"sidebar",description:""},
  ]);
});
