"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const {
  stageLegacyResources,
  stageReleaseSupplementalResources,
  activateStagedProfile,
  rollbackActivatedProfile,
  sha256File,
} = require("./native-profile-files.cjs");

test("只读复制白名单资源并剥离敏感键与数据库文件，源目录完全不变", (t) => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "al25-files-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const src = path.join(root, "legacy-home");
  const staged = path.join(root, "staged-profile");
  fs.mkdirSync(path.join(src, "uploads"), { recursive: true });
  fs.mkdirSync(path.join(src, "skills"), { recursive: true });
  fs.mkdirSync(staged, { recursive: true });
  fs.writeFileSync(path.join(src, "uploads", "note.md"), "# 附件\n内容");
  fs.writeFileSync(path.join(src, "uploads", "leak.sqlite3"), "secret");
  fs.writeFileSync(path.join(src, "uploads", ".env"), "KEY=1");
  fs.writeFileSync(path.join(src, "skills", "demo.md"), "skill body");
  fs.writeFileSync(
    path.join(src, "settings.json"),
    JSON.stringify({ theme: "dark", api_key: "sk-123", nested: { access_token: "tok", font: "mono" } }),
  );
  const srcSettingsSha = sha256File(path.join(src, "settings.json"));

  const receipt = stageLegacyResources({ sourceHome: src, targetStagingDir: staged });
  assert.equal(receipt.source_untouched, true);
  assert.equal(receipt.settings_normalized, true);
  assert.equal(sha256File(path.join(src, "settings.json")), srcSettingsSha);
  assert.equal(fs.existsSync(path.join(staged, "uploads", "note.md")), true);
  assert.equal(fs.existsSync(path.join(staged, "uploads", "leak.sqlite3")), false);
  assert.equal(fs.existsSync(path.join(staged, "uploads", ".env")), false);
  assert.equal(fs.existsSync(path.join(staged, "skills", "demo.md")), true);
  const migrated = JSON.parse(fs.readFileSync(path.join(staged, "settings.migrated.json"), "utf8"));
  assert.equal(migrated.theme, "dark");
  assert.equal(migrated.api_key, undefined);
  assert.equal(migrated.nested.access_token, undefined);
  assert.equal(migrated.nested.font, "mono");
});

test("附加资源冲突只影响该项目，后续文件仍核对；重试仅补齐缺失资源",t=>{
  const root=fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(),"migration-files-")));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const legacyDataDir=path.join(root,"old"),backendHome=path.join(root,"new");
  const source=path.join(legacyDataDir,"uploads"),dest=path.join(backendHome,"uploads");
  fs.mkdirSync(source,{recursive:true});fs.mkdirSync(dest,{recursive:true});
  fs.writeFileSync(path.join(source,"a-conflict.md"),"legacy");
  fs.writeFileSync(path.join(dest,"a-conflict.md"),"new-data");
  fs.writeFileSync(path.join(source,"b-later.md"),"later");
  fs.mkdirSync(path.join(source,"0123456789abcdef"));
  fs.writeFileSync(path.join(source,"0123456789abcdef","auth.json"),"fixture");
  const args={legacyDataDir,backendHome};
  const first=stageReleaseSupplementalResources(args);
  assert.equal(first.failed,1);
  assert.equal(first.failed_details[0].path,"uploads/a-conflict.md");
  assert.equal(first.copied,1);
  assert.equal(first.skipped,1);
  assert.deepEqual(first.skipped_details[0],{path:"uploads/0123456789abcdef/auth.json",
    reason:"excluded_upload_sensitive_or_database",attachment_id:"0123456789abcdef",reference_status:"legacy_upload_identity_only"});
  assert.equal(fs.readFileSync(path.join(dest,"a-conflict.md"),"utf8"),"new-data");
  assert.equal(fs.readFileSync(path.join(dest,"b-later.md"),"utf8"),"later");
  assert.equal(fs.readFileSync(path.join(source,"a-conflict.md"),"utf8"),"legacy");
  // 模拟用户已手工保留冲突文件，新的迁移过程不会主动删除任何目标。
  fs.renameSync(path.join(dest,"a-conflict.md"),path.join(dest,"new-data.md"));
  const second=stageReleaseSupplementalResources(args);
  assert.equal(second.failed,0);
  assert.equal(second.copied,1);
  assert.equal(second.already_verified,1);
  assert.equal(second.total_files,2);
  assert.equal(fs.readFileSync(path.join(dest,"new-data.md"),"utf8"),"new-data");
  assert.equal(fs.readFileSync(path.join(dest,"a-conflict.md"),"utf8"),"legacy");
  assert.equal(fs.existsSync(path.join(dest,"0123456789abcdef","auth.json")),false);
});
test("真实旧微应用根优先，不混合备用同名应用，不自动迁入可执行插件",t=>{
  const root=fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(),"migration-optional-")));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const legacyDataDir=path.join(root,"data"),legacyDotDir=path.join(root,"dot"),backendHome=path.join(root,"engine");
  const primary=path.join(legacyDotDir,"microapps","same");
  const secondary=path.join(legacyDataDir,"apps","same");
  const different=path.join(legacyDataDir,"apps","different");
  for(const dir of [primary,secondary,different,path.join(legacyDotDir,"plugins")])fs.mkdirSync(dir,{recursive:true});
  fs.writeFileSync(path.join(primary,"index.html"),"primary");
  fs.writeFileSync(path.join(secondary,"index.html"),"backup");
  fs.writeFileSync(path.join(secondary,"extra.html"),"must-not-mix");
  fs.writeFileSync(path.join(different,"index.html"),"other");
  const args={legacyDataDir,legacyDotDir,backendHome};
  const report=stageReleaseSupplementalResources(args);
  assert.equal(report.failed,0);
  assert.equal(report.total_files,2);
  assert.equal(fs.readFileSync(path.join(backendHome,"apps","same","index.html"),"utf8"),"primary");
  assert.equal(fs.readFileSync(path.join(backendHome,"apps","different","index.html"),"utf8"),"other");
  assert.equal(fs.existsSync(path.join(backendHome,"apps","same","extra.html")),false);
  assert.ok(report.skipped_details.some(x=>x.reason==="secondary_legacy_root"&&x.path==="apps/same"));
  assert.ok(report.skipped_details.some(x=>x.reason==="plugin_requires_explicit_review"));
  const retry=stageReleaseSupplementalResources(args);
  assert.equal(retry.already_verified,2);assert.equal(retry.failed,0);
  assert.equal(fs.readFileSync(path.join(secondary,"index.html"),"utf8"),"backup");
});
test("附加资源链接不被复制且明确列入排除清单，同目录其余文件正常核对",t=>{
  const root=fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(),"migration-links-")));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const legacyDataDir=path.join(root,"old"),backendHome=path.join(root,"new");
  const source=path.join(legacyDataDir,"uploads"),outside=path.join(root,"outside");
  fs.mkdirSync(source,{recursive:true});fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside,"private.md"),"fixture");
  fs.writeFileSync(path.join(source,"z-note.md"),"ok");
  fs.symlinkSync(outside,path.join(source,"a-link"),process.platform==="win32"?"junction":"dir");
  const result=stageReleaseSupplementalResources({legacyDataDir,backendHome});
  assert.equal(result.failed,0);
  assert.equal(result.copied,1);
  assert.deepEqual(result.skipped_details,[{path:"uploads/a-link",reason:"excluded_link"}]);
  assert.equal(fs.existsSync(path.join(backendHome,"uploads","a-link")),false);
  assert.equal(fs.readFileSync(path.join(outside,"private.md"),"utf8"),"fixture");
});

test("原子激活校验回执指纹并支持安全回退而不删除旧数据", (t) => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "al25-act-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const staged = path.join(root, "staged");
  const live = path.join(root, "live");
  const backup = path.join(root, "backup");
  const failed = path.join(root, "failed");
  fs.mkdirSync(staged, { recursive: true });
  fs.mkdirSync(live, { recursive: true });
  fs.writeFileSync(path.join(live, "old.txt"), "old");
  fs.writeFileSync(path.join(staged, ".chatcoder-rust-profile"), "ChatCoder:rust-desktop:v1\n");
  fs.writeFileSync(path.join(staged, "chatcoder.sqlite3"), "sqlite-bytes");
  const sha = sha256File(path.join(staged, "chatcoder.sqlite3"));
  fs.writeFileSync(path.join(staged, "upgrade-receipt.json"), JSON.stringify({ target_sha256: sha }));

  const act = activateStagedProfile({ stagedDir: staged, liveDir: live, backupDir: backup });
  assert.equal(act.backup_dir, backup);
  assert.equal(fs.readFileSync(path.join(live, "chatcoder.sqlite3"), "utf8"), "sqlite-bytes");
  assert.equal(fs.readFileSync(path.join(backup, "old.txt"), "utf8"), "old");

  const rb = rollbackActivatedProfile({ liveDir: live, backupDir: backup, failedTargetDir: failed });
  assert.equal(rb.restored, live);
  assert.equal(fs.readFileSync(path.join(live, "old.txt"), "utf8"), "old");
  assert.equal(fs.readFileSync(path.join(failed, "chatcoder.sqlite3"), "utf8"), "sqlite-bytes");
});
