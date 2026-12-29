"use strict";
// plan-align23-2：B03/B05 老版非数据库资源只读拷贝、SHA-256 核验、原子激活与失败回退。
// 铁律：源目录严格只读（禁止写入或删除）；拒绝符号链接/联接点；跳过数据库与凭据文件；
// 未通过完整校验前绝不替换现用资料目录，切换失败自动恢复原目录。
const fs = require("node:fs");
const path = require("node:path");
const { createHash } = require("node:crypto");

const ALLOWED_RESOURCE_DIRS = ["uploads", "apps", "extensions", "skills", "market"];
const SKIP_FILE_RE = /^(?:\.env(?:\.|$)|auth\.json$|cookies|vault)|\.(?:db3?|sqlite3?)(?:-(?:wal|shm|journal))?$/i;
const SECRET_KEY_RE = /(?:api_?key|access_?token|refresh_?token|id_?token|client_?secret|password|cookie|credential|private_?key)/i;
const PROFILE_MARKER = ".chatcoder-rust-profile";
const DB_NAME = "chatcoder.sqlite3";
const UPGRADE_RECEIPT = "upgrade-receipt.json";
const RESOURCES_RECEIPT = "resources-receipt.json";
const ACTIVATION_RECEIPT = "activation-receipt.json";

function sha256File(file) {
  const hash = createHash("sha256");
  const buf = Buffer.allocUnsafe(64 * 1024);
  const fd = fs.openSync(file, "r");
  try {
    let n;
    while ((n = fs.readSync(fd, buf, 0, buf.length, null)) > 0) {
      hash.update(buf.subarray(0, n));
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest("hex");
}

function assertOrdinaryDir(dir, label) {
  if (typeof dir !== "string" || !path.isAbsolute(dir) || path.resolve(dir) !== dir) {
    throw new Error(`${label}必须为规范化绝对路径`);
  }
  const stat = fs.lstatSync(dir);
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error(`${label}不可为符号链接或非目录`);
  }
  if (fs.realpathSync.native(dir).toLowerCase() !== dir.toLowerCase()) {
    throw new Error(`${label}路径包含重定向或联接点`);
  }
}

function assertAbsent(target, label) {
  try {
    fs.lstatSync(target);
  } catch (err) {
    if (err && err.code === "ENOENT") return;
    throw err;
  }
  throw new Error(`${label}已存在，拒绝覆盖`);
}

function isPlainObject(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function scrubSettingsValue(value, keyPath = "") {
  if (Array.isArray(value)) return value.map((item, idx) => scrubSettingsValue(item, `${keyPath}[${idx}]`));
  if (!isPlainObject(value)) return value;
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    if (SECRET_KEY_RE.test(k)) continue;
    out[k] = scrubSettingsValue(v, keyPath ? `${keyPath}.${k}` : k);
  }
  return out;
}

function copyDirVerified(srcDir, dstDir, relPrefix, files, skipped, createdPaths, totalRef, skipExisting = false) {
  if (!fs.existsSync(dstDir)) {
    fs.mkdirSync(dstDir, { recursive: true });
    createdPaths.push(dstDir);
  }
  const entries = fs.readdirSync(srcDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    const from = path.join(srcDir, entry.name);
    const to = path.join(dstDir, entry.name);
    const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
    const st = fs.lstatSync(from);
    if (st.isSymbolicLink()) {
      throw new Error(`拒绝复制符号链接：${rel}`);
    }
    if (st.isDirectory()) {
      copyDirVerified(from, to, rel, files, skipped, createdPaths, totalRef, skipExisting);
      continue;
    }
    if (!st.isFile()) {
      skipped.push({ path: rel, reason: "unsupported_entry" });
      continue;
    }
    if (SKIP_FILE_RE.test(entry.name)) {
      skipped.push({ path: rel, reason: "excluded_secret_or_database" });
      continue;
    }
    if (skipExisting && fs.existsSync(to)) {
      skipped.push({ path: rel, reason: "already_exists" });
      continue;
    }
    const before = sha256File(from);
    fs.copyFileSync(from, to, fs.constants.COPYFILE_EXCL);
    createdPaths.push(to);
    const afterTarget = sha256File(to);
    const afterSource = sha256File(from);
    if (before !== afterSource) {
      throw new Error(`源资源在复制期间发生变化：${rel}`);
    }
    if (before !== afterTarget) {
      throw new Error(`复制校验不一致：${rel}`);
    }
    const targetStat = fs.statSync(to);
    totalRef.bytes += targetStat.size;
    files.push({ path: rel, bytes: targetStat.size, sha256: afterTarget });
  }
}

// plan-r0108-migration：附加文件逐个验证，从未启动的新版目录恢复时重核已复制内容。
// 既有目标不覆盖；坏文件不因同级文件排在它后面而失去核对机会。
function optionalStat(p) {
  try { return fs.lstatSync(p); }
  catch (err) { if (err?.code === "ENOENT") return null; throw err; }
}
function assertCanonicalFile(p) {
  if(!fs.lstatSync(p).isFile()||fs.realpathSync.native(p).toLowerCase()!==path.resolve(p).toLowerCase())
    throw new Error("非普通文件或路径被重定向");
}
function verifyOrPublishReleaseFile(from,to,rel,report,required) {
  assertCanonicalFile(from);
  const before=sha256File(from);
  const existing=optionalStat(to);
  let bytes, status;
  if(existing){
    assertCanonicalFile(to);
    if(sha256File(to)!==before){
      if(required)throw new Error("新版目标含不同内容，不会覆盖；请先保留并核对新版冲突附件");
      report.skipped_details.push({path:rel,reason:"optional_target_conflict",preserved:"existing_new_target"});
      return;
    }
    if(sha256File(from)!==before)throw new Error("源内容在核对期间发生变化");
    bytes=fs.statSync(to).size;
    status="already_verified";
  }else{
    // 同目录临时文件先校验，再以不覆盖的硬链接发布。最终文件不会暴露复制中的半成品。
    // 任一环节失败都只清理本次私有暂存；下一次重试时重新核对。
    const parent=path.dirname(to);
    assertOrdinaryDir(parent,"附加资源目标目录");
    const tempDir=fs.mkdtempSync(path.join(parent,".upgrade-resource-"));
    const staged=path.join(tempDir,"content");
    try{
      fs.copyFileSync(from,staged,fs.constants.COPYFILE_EXCL);
      if(sha256File(from)!==before)throw new Error("源内容在复制期间发生变化");
      if(sha256File(staged)!==before)throw new Error("复制校验不一致");
      bytes=fs.statSync(staged).size;
      assertOrdinaryDir(parent,"附加资源目标目录");
      fs.linkSync(staged,to); // 若目标被另一个进程占用，返回 EEXIST，不替换。
      status="copied";
    }finally{
      try{fs.unlinkSync(staged);}catch{}
      try{fs.rmdirSync(tempDir);}catch{}
    }
  }
  report.total_bytes+=bytes;
  report.files.push({path:rel,bytes,sha256:before,status});
  report[status]++;
}
function copyReleaseTree(src,dst,label,report,{required=false,skipTop=null,topNames=null,primaryLabel=""}={}) {
  try {
    const st=optionalStat(src);
    if(!st)return;
    if(st.isSymbolicLink()){
      report.skipped_details.push({path:label,reason:"excluded_link"});
      return;
    }
    if(!st.isDirectory())throw new Error("源资源目录不是普通目录");
    assertOrdinaryDir(src,"附加资源源目录");
    if(!optionalStat(dst))fs.mkdirSync(dst,{recursive:true});
    assertOrdinaryDir(dst,"附加资源目标目录");
    for(const entry of fs.readdirSync(src,{withFileTypes:true}).sort((a,b)=>a.name.localeCompare(b.name))){
      const from=path.join(src,entry.name),to=path.join(dst,entry.name),rel=label+"/"+entry.name;
      const key=entry.name.toLowerCase();
      topNames?.add(key);
      if(skipTop?.has(key)){
        report.skipped_details.push({path:rel,reason:"secondary_legacy_root",preserved:primaryLabel+"/"+entry.name});
        continue;
      }
      try{
        const item=fs.lstatSync(from);
        if(item.isSymbolicLink()){
          report.skipped_details.push({path:rel,reason:"excluded_link"});
        }else if(SKIP_FILE_RE.test(entry.name)){
          // 旧附件通常为 uploads/<16 位十六进制 file_id>/<filename>。
          // 即使扩展名可能是用户真实上传的文件，仍不自动复制疑似凭据或数据库。
          const identity=required&&/^uploads\/([0-9a-f]{16})\/[^/]+$/.exec(rel);
          report.skipped_details.push({path:rel,reason:required?"excluded_upload_sensitive_or_database":"excluded_secret_or_database",
            ...(identity?{attachment_id:identity[1],reference_status:"legacy_upload_identity_only"}:{})});
        }else if(item.isDirectory()){
          copyReleaseTree(from,to,rel,report,{required});
        }else if(item.isFile()){
          verifyOrPublishReleaseFile(from,to,rel,report,required);
        }else{
          report.skipped_details.push({path:rel,reason:"unsupported_entry"});
        }
      }catch(err){
        report.failed_details.push({path:rel,reason:err?.code||String(err?.message||"复制失败")});
      }
    }
  }catch(err){
    report.failed_details.push({path:label,reason:err?.code||String(err?.message||"目录核对失败")});
  }
}
function stageReleaseSupplementalResources({ legacyDataDir, legacyDotDir, backendHome }) {
  const report={version:1,files:[],total_bytes:0,copied:0,already_verified:0,skipped_details:[],failed_details:[]};
  const tryCopyDir = (src,dst,label,options) => {
    if(src&&dst)copyReleaseTree(src,dst,label,report,options);
  };
  // 旧正式入口实际默认 ~/.chatcoder/microapps 及 microapps-ext；同名应用不混合两套代码。
  // LocalAppData 下的历史备用目录只补主根不存在的顶层项目。
  const primary={apps:{name:"microapps",seen:new Set()},extensions:{name:"microapps-ext",seen:new Set()}};
  if(legacyDotDir&&backendHome){
    for(const [dirName,info] of Object.entries(primary)){
      const before=report.failed_details.length;
      tryCopyDir(path.join(legacyDotDir,info.name),path.join(backendHome,dirName),
        "dot/"+info.name,{topNames:info.seen});
      info.failed=report.failed_details.length>before;
    }
    // 旧插件目录可能包含可执行 Cordis 包，迁入活动插件目录会自动加载。
    // 不读取、不复制、不启动这些插件；保留原位，要求用户审阅后手动导入。
    try{
      if(optionalStat(path.join(legacyDotDir,"plugins"))){
        report.skipped_details.push({path:"dot/plugins",reason:"plugin_requires_explicit_review"});
      }
    }catch(err){report.failed_details.push({path:"dot/plugins",reason:err?.code||"无法核对插件目录"});}
  }
  if(legacyDataDir&&backendHome){
    for(const dirName of ALLOWED_RESOURCE_DIRS){
      const info=primary[dirName];
      if(info?.failed)continue; // 主根未完成，先保留备用根，避免形成混合版本。
      tryCopyDir(path.join(legacyDataDir,dirName),path.join(backendHome,dirName),dirName,
        {required:dirName==="uploads",skipTop:info?.seen,primaryLabel:info?"dot/"+info.name:""});
    }
  }
  return {...report,total_files:report.files.length,skipped:report.skipped_details.length,failed:report.failed_details.length};
}

function stageLegacyResources({ sourceHome, targetStagingDir, settingsFileName = "settings.json", settingsFilter }) {
  assertOrdinaryDir(sourceHome, "源资料目录");
  assertOrdinaryDir(targetStagingDir, "暂存资料目录");
  const files = [];
  const skipped = [];
  const createdPaths = [];
  const totalRef = { bytes: 0 };
  let settingsNormalized = false;

  try {
    for (const dirName of ALLOWED_RESOURCE_DIRS) {
      const src = path.join(sourceHome, dirName);
      if (!fs.existsSync(src)) continue;
      const st = fs.lstatSync(src);
      if (st.isSymbolicLink() || !st.isDirectory()) {
        throw new Error(`源资源目录异常（疑似链接）：${dirName}`);
      }
      const dst = path.join(targetStagingDir, dirName);
      assertAbsent(dst, `暂存目录 ${dirName}`);
      copyDirVerified(src, dst, dirName, files, skipped, createdPaths, totalRef);
    }

    let srcSettings = path.join(sourceHome, settingsFileName);
    if (!fs.existsSync(srcSettings) && settingsFileName === "settings.json") {
      const legacyCfg = path.join(sourceHome, "config.json");
      if (fs.existsSync(legacyCfg)) srcSettings = legacyCfg;
    }
    if (fs.existsSync(srcSettings)) {
      const st = fs.lstatSync(srcSettings);
      if (st.isSymbolicLink() || !st.isFile()) {
        throw new Error("源配置文件异常（疑似链接）");
      }
      const before = sha256File(srcSettings);
      const raw = JSON.parse(fs.readFileSync(srcSettings, "utf8"));
      if (!isPlainObject(raw)) {
        throw new Error("源配置文件格式不是 JSON 对象");
      }
      const clean = typeof settingsFilter === "function" ? settingsFilter(raw) : scrubSettingsValue(raw);
      const afterSource = sha256File(srcSettings);
      if (before !== afterSource) {
        throw new Error("源配置文件在读取期间发生变化");
      }
      const dstSettings = path.join(targetStagingDir, "settings.migrated.json");
      assertAbsent(dstSettings, "归一化配置文件");
      const bytes = Buffer.from(JSON.stringify(clean, null, 2) + "\n", "utf8");
      fs.writeFileSync(dstSettings, bytes, { flag: "wx" });
      createdPaths.push(dstSettings);
      settingsNormalized = true;
      totalRef.bytes += bytes.length;
      files.push({
        path: "settings.migrated.json",
        bytes: bytes.length,
        sha256: sha256File(dstSettings),
        source_sha256: before,
      });
    }

    const receipt = {
      version: 1,
      source_home: sourceHome,
      target_staging_dir: targetStagingDir,
      source_untouched: true,
      settings_normalized: settingsNormalized,
      total_files: files.length,
      total_bytes: totalRef.bytes,
      files,
      skipped,
      created_at: new Date().toISOString(),
    };
    const receiptPath = path.join(targetStagingDir, RESOURCES_RECEIPT);
    assertAbsent(receiptPath, "资源迁移回执");
    fs.writeFileSync(receiptPath, JSON.stringify(receipt, null, 2) + "\n", { flag: "wx" });
    createdPaths.push(receiptPath);
    return receipt;
  } catch (err) {
    // 失败时仅清理本次在暂存目录内创建的路径，绝不触碰源目录。
    for (let i = createdPaths.length - 1; i >= 0; i--) {
      const target = createdPaths[i];
      try {
        const st = fs.lstatSync(target);
        if (st.isDirectory()) fs.rmdirSync(target);
        else fs.unlinkSync(target);
      } catch {}
    }
    throw err;
  }
}

function verifyStagedProfile(stagedDir) {
  assertOrdinaryDir(stagedDir, "待激活暂存目录");
  for (const required of [PROFILE_MARKER, DB_NAME, UPGRADE_RECEIPT]) {
    const full = path.join(stagedDir, required);
    const st = fs.lstatSync(full);
    if (st.isSymbolicLink() || !st.isFile() || st.size === 0) {
      throw new Error(`待激活资料缺少有效文件：${required}`);
    }
  }
  const receipt = JSON.parse(fs.readFileSync(path.join(stagedDir, UPGRADE_RECEIPT), "utf8"));
  if (typeof receipt.target_sha256 !== "string" || sha256File(path.join(stagedDir, DB_NAME)) !== receipt.target_sha256) {
    throw new Error("待激活数据库指纹与升级回执不一致");
  }
  const resReceiptPath = path.join(stagedDir, RESOURCES_RECEIPT);
  if (fs.existsSync(resReceiptPath)) {
    const resReceipt = JSON.parse(fs.readFileSync(resReceiptPath, "utf8"));
    for (const item of resReceipt.files || []) {
      const full = path.join(stagedDir, item.path);
      if (sha256File(full) !== item.sha256) {
        throw new Error(`待激活资源指纹不一致：${item.path}`);
      }
    }
  }
  return receipt;
}

function activateStagedProfile({ stagedDir, liveDir, backupDir }) {
  verifyStagedProfile(stagedDir);
  if (typeof liveDir !== "string" || !path.isAbsolute(liveDir) || path.resolve(liveDir) !== liveDir) {
    throw new Error("目标资料目录必须为规范化绝对路径");
  }
  if (path.dirname(stagedDir).toLowerCase() !== path.dirname(liveDir).toLowerCase()) {
    throw new Error("暂存目录与目标资料目录必须位于同一父目录以保证原子切换");
  }
  let movedOld = false;
  if (fs.existsSync(liveDir)) {
    assertOrdinaryDir(liveDir, "现用资料目录");
    if (!backupDir || !path.isAbsolute(backupDir) || path.resolve(backupDir) !== backupDir) {
      throw new Error("替换现有资料时必须指定绝对备份目录");
    }
    if (path.dirname(backupDir).toLowerCase() !== path.dirname(liveDir).toLowerCase()) {
      throw new Error("备份目录必须与现用资料目录位于同一父目录");
    }
    assertAbsent(backupDir, "备份目录");
    fs.renameSync(liveDir, backupDir);
    movedOld = true;
  }
  try {
    fs.renameSync(stagedDir, liveDir);
  } catch (err) {
    if (movedOld) {
      try { fs.renameSync(backupDir, liveDir); } catch {}
    }
    throw new Error(`激活新版资料失败，已尝试恢复原目录：${err && err.message ? err.message : String(err)}`);
  }
  const activation = {
    version: 1,
    live_dir: liveDir,
    backup_dir: movedOld ? backupDir : null,
    activated_at: new Date().toISOString(),
    rollback_guide: movedOld
      ? `如需回退，请关闭应用后将 ${backupDir} 恢复为 ${liveDir}。`
      : "首次激活无旧目录备份，如需回退请重新启动老版本。",
  };
  fs.writeFileSync(path.join(liveDir, ACTIVATION_RECEIPT), JSON.stringify(activation, null, 2) + "\n", { flag: "wx" });
  return activation;
}

function rollbackActivatedProfile({ liveDir, backupDir, failedTargetDir }) {
  assertOrdinaryDir(backupDir, "备份资料目录");
  assertAbsent(failedTargetDir, "失败资料保留目录");
  if (fs.existsSync(liveDir)) {
    assertOrdinaryDir(liveDir, "当前资料目录");
    fs.renameSync(liveDir, failedTargetDir);
  }
  try {
    fs.renameSync(backupDir, liveDir);
  } catch (err) {
    if (fs.existsSync(failedTargetDir) && !fs.existsSync(liveDir)) {
      try { fs.renameSync(failedTargetDir, liveDir); } catch {}
    }
    throw err;
  }
  return { restored: liveDir, preservedFailed: fs.existsSync(failedTargetDir) ? failedTargetDir : null };
}

module.exports = {
  ALLOWED_RESOURCE_DIRS,
  stageLegacyResources,
  stageReleaseSupplementalResources,
  verifyStagedProfile,
  activateStagedProfile,
  rollbackActivatedProfile,
  scrubSettingsValue,
  sha256File,
};
