// plan-fix21-1 仅向隔离后端传递选定的 CLI 文件，不继承用户的账号目录或整条 PATH。
const path = require("node:path");
const fs = require("node:fs");
const {createHash} = require("node:crypto");

// Official Windows package metadata only. It neither launches the app nor reads account/profile data.
let storeLookup;
function registeredCodex(){
  if(storeLookup)return storeLookup;
  if(process.platform!=="win32")return Promise.resolve(undefined);
  storeLookup=new Promise(resolve=>{
    const root="C:\\Windows",bin=path.join(root,"System32","WindowsPowerShell","v1.0");
    const exe=path.join(bin,"powershell.exe"),appx=path.join(bin,"Modules","Appx","Appx.psd1");
    try{
      if([exe,appx].some(p=>fs.realpathSync.native(p).toLowerCase()!==p.toLowerCase()))return resolve(undefined);
      const cmd="$ErrorActionPreference='Stop';Import-Module '"+appx+"' -ErrorAction Stop;"+
        "$p=@(Appx\\Get-AppxPackage -Name 'OpenAI.Codex' -ErrorAction Stop | Where-Object {"+
        "$_.PackageFamilyName -ceq 'OpenAI.Codex_2p2nqsd0c76g0' -and $_.SignatureKind -eq 'Store' -and "+
        "$_.Status -eq 'Ok' -and -not $_.IsDevelopmentMode});if($p.Count -gt 0){[Console]::Write('1')}else{[Console]::Write('0')}";
      require("node:child_process").execFile(exe,["-NoLogo","-NoProfile","-NonInteractive","-Command",cmd],
        {cwd:bin,windowsHide:true,timeout:900,maxBuffer:4096,encoding:"utf8",shell:false,
          env:{SystemRoot:root,windir:root,SystemDrive:"C:",PATH:path.join(root,"System32"),PSModulePath:path.join(bin,"Modules")}},
        (err,out)=>resolve(err?undefined:out.trim()==="1"?true:out.trim()==="0"?false:undefined));
    }catch{resolve(undefined);}
  });
  return storeLookup;
}
function discover(env=process.env,observeInstall=true) {
  const local=env.LOCALAPPDATA, user=env.USERPROFILE, appdata=env.APPDATA, pf=env.ProgramFiles;
  const dirs=(env.PATH||"").split(path.delimiter).filter(d=>path.isAbsolute(d));
  function find(name,roots) {
    for (const dir of [...roots,...dirs]) {
      if (!dir || !path.isAbsolute(dir)) continue;
      try {
        const file=fs.realpathSync.native(path.join(dir,name));
        if (path.basename(file).toLowerCase()!==name || !/^[a-z]:\\/i.test(file)) continue;
        const st=fs.lstatSync(file);
        if (!st.isFile() || st.size>512*1024*1024) continue;
        return file;
      } catch {}
    }
  }
  const exe=find("codex.exe",[local&&path.join(local,"Programs","OpenAI","Codex","bin"),local&&path.join(local,"codex","bin"),local&&path.join(local,"Programs","codex","bin"),local&&path.join(local,"Microsoft","WindowsApps"),user&&path.join(user,".local","bin"),user&&path.join(user,".nvmd","bin"),user&&path.join(user,".codex","bin")]);
  const agy=find("agy.exe",[local&&path.join(local,"agy","bin"),local&&path.join(local,"Programs","Antigravity","bin"),local&&path.join(local,"Programs","Google","Antigravity","bin"),local&&path.join(local,"Programs","agy","bin"),pf&&path.join(pf,"Antigravity","bin"),pf&&path.join(pf,"Google","Antigravity","bin"),user&&path.join(user,".local","bin"),user&&path.join(user,".nvmd","bin"),appdata&&path.join(appdata,"npm")]);
  let codex;
  try {
    if(exe)codex={exe,sha256:createHash("sha256").update(fs.readFileSync(exe)).digest("hex")};
  } catch {}
  if(!observeInstall)return {codex,agy};
  // Installation observations are never passed as executable paths to a runner.
  const file=(root,...parts)=>{
    if(!root||!path.isAbsolute(root))return false;
    try{return fs.statSync(path.join(root,...parts)).isFile();}catch{return false;}
  };
  function packagedCodex(){
    if(!pf||!path.isAbsolute(pf))return false;
    const dir=path.join(pf,"WindowsApps");
    try{return fs.readdirSync(dir,{withFileTypes:true}).some(e=>e.isDirectory()&&
      /^OpenAI\.Codex_[\d.]+_(?:x64|arm64|x86|neutral)__2p2nqsd0c76g0$/i.test(e.name)&&
      file(dir,e.name,"app","resources","codex.exe"));}catch{return false;}
  }
  const installed={
    codex:!!codex||file(user,".codex","bin","codex.exe")||file(user,".nvmd","bin","codex.exe")||
      file(appdata,"npm","node_modules","@openai","codex","bin","codex.js")||
      file(local,"Microsoft","WindowsApps","codex.exe")||packagedCodex(),
    antigravity:!!agy||file(local,"Programs","Antigravity","Antigravity.exe")||
      file(local,"Programs","Google","Antigravity","Antigravity.exe")||file(pf,"Google","Antigravity","Antigravity.exe")||
      file(pf,"Antigravity","Antigravity.exe")||file(user,".nvmd","bin","agy.exe"),
  };
  return {codex,agy,installed};
}
module.exports={discover,registeredCodex};
