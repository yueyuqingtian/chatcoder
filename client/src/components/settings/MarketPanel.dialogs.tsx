import { useEffect, useId, useRef, useState } from "react";
import { readConnectors } from "../../../../frontend/src/core/connectorImport";
import { api } from "../../api/client";
import { Modal } from "../Modal";
import { Input, Textarea } from "../ui";
import { IconRefresh, IconFolder } from "../icons";
import { notify as toast } from "../../store/toast";

/* ── 主动作对话框（插件安装 / 技能导入 / 连接器添加）──
 * plan-41-198 S3：导出供设置页「扩展管理」复用，保证两处的导入/扫描通道完全一致。 */
export function ActionDialogs({ which, onClose, onDone, render }: {
  render?:(form:import("../../../../frontend/src/market/contract").ImportForm)=>React.ReactNode;
  which: null | "plugin" | "skill" | "connector";
  onClose: () => void;
  onDone: () => Promise<void>;
}) {
  const [busy, setBusy] = useState(false);
  const submitting=useRef(false);
  // 插件：目录 / Git
  const [pluginPath, setPluginPath] = useState("");
  const [gitUrl, setGitUrl] = useState("");
  // 技能：本地导入路径与模式 + 仓库 URL + 扫描
  const [skillPath, setSkillPath] = useState("");
  const [skillMode, setSkillMode] = useState<"copy" | "link">("link");
  const [repoUrl, setRepoUrl] = useState("");
  // 连接器：JSON 文本 + 手动创建
  const [mcpJson, setMcpJson] = useState("");
  const [mcpError, setMcpError] = useState<string | null>(null);
  const [mcpPending, setMcpPending] = useState(false);
  const [scanPrompt,setScanPrompt]=useState(false);
  const mcpInput = useRef<HTMLTextAreaElement>(null);
  const mcpErrorId = useId();

  useEffect(() => {
    if (!which) {
      setPluginPath(""); setGitUrl(""); setSkillPath(""); setRepoUrl(""); setMcpJson(""); setMcpError(null); setMcpPending(false);setScanPrompt(false);
    }
  }, [which]);

  if (!which) return null;

  const cancel=()=>{if(!busy&&!submitting.current)onClose();};
  const cancelConnector=()=>{if(scanPrompt)setScanPrompt(false);else cancel();};
  const pickDir = async (setter: (v: string) => void) => {
    const dir = await window.chatcoderAPI?.selectDirectory?.();
    if (dir) setter(dir);
  };

  const run = async (fn: () => Promise<void | false>) => {
    if (busy||submitting.current) return;
    submitting.current=true;
    setBusy(true);
    try { if (await fn() !== false) await onDone(); }
    catch { toast.error("操作未能确认，请先核对已安装列表，再决定是否重试。"); }
    finally { submitting.current=false;setBusy(false); }
  };

  const acceptServer=(saved:Awaited<ReturnType<typeof api.createMcpServer>>,name:string)=>{
    if(!Number.isSafeInteger(saved?.id)||saved.id<=0||saved.name!==name||saved.is_active!==false)throw Error();
  };
  const incomplete=(confirmed:number):false=>{
    setMcpPending(true);
    setMcpError(`已确认导入 ${confirmed} 项，第 ${confirmed+1} 项结果未确认。请先到「已安装」核对，避免重复导入。`);
    return false;
  };
  const importMcpJson = async (): Promise<void | false> => {
    if (busy || mcpPending) return false;
    const checked = readConnectors(mcpJson);
    if (!checked.ok) {
      setMcpError(checked.error);
      mcpInput.current?.focus();
      return false;
    }
    setMcpError(null);
    let confirmed = 0;
    try {
      for (const row of checked.rows) {
        const saved=await api.createMcpServer(row);
        acceptServer(saved,row.name);
        confirmed += 1;
      }
    } catch {
      // 一批按条提交，不把中途断线当作整批成功，也不自动重发已成功的条目。
      return incomplete(confirmed);
    }
    toast.success(`已导入 ${confirmed} 个连接器（默认未启用，可在扩展管理中开启）`);
  };

  const installPlugin=()=>void run(async()=>{
    const reply=gitUrl.trim()?await api.pluginInstallGit(gitUrl.trim()):await api.pluginInstallDir(pluginPath.trim());
    if(reply?.ok!==true||!reply.name?.trim())throw Error();
    toast.success("插件已安装，请到「已安装」核对启用状态。");
  });
  const importSkill=()=>void run(async()=>{
    if (repoUrl.trim()) {
      const saved=await api.createSkillRepo({ url: repoUrl.trim() });
      if(!saved?.id?.trim()||saved.url!==repoUrl.trim())throw Error();
      toast.success("技能仓库已添加，可在「设置 → 扩展管理」中同步并导入其技能");
    } else {
      const res = await api.importLocalSkill({ path: skillPath.trim(), mode: skillMode });
      if(res?.ok!==true||!Array.isArray(res.imported)||!Array.isArray(res.skipped)
        ||res.count!==res.imported.length)throw Error();
      toast.success(`已导入 ${res.count} 个技能${res.skipped.length ? `（跳过重名 ${res.skipped.length} 个）` : ""}`);
    }
  });
  const scanSkills=()=>void run(async()=>{
    const res = await api.scanSkills();
    if(!Number.isSafeInteger(res?.added)||res.added<0)throw Error();
    toast.success(`已扫描本机技能目录（新增 ${res.added} 个）`);
  });
  if(render&&which!=="connector"){
    const plugin=which==="plugin";
    const path=plugin?pluginPath:skillPath,url=plugin?gitUrl:repoUrl;
    const setPath=(v:string)=>{if(plugin){setPluginPath(v);setGitUrl("");}else{setSkillPath(v);setRepoUrl("");}};
    const setUrl=(v:string)=>{if(plugin){setGitUrl(v);setPluginPath("");}else{setRepoUrl(v);setSkillPath("");}};
    return render({which,loading:busy,path,url,mode:skillMode,setPath,setUrl,setMode:setSkillMode,pick:()=>void pickDir(setPath),
      scan:scanSkills,cancel:onClose,submit:plugin?installPlugin:importSkill});
  }

  if (which === "plugin") {
    return (
      <Modal
        open
        onClose={cancel}
        title="安装插件"
        subtitle="从本地目录或 Git 仓库安装；插件贡献的技能会自动并入技能列表"
        width={620}
        footer={
          <>
            <button className="btn btn-ghost btn-sm" disabled={busy} onClick={cancel}>取消</button>
            <button className="btn btn-primary btn-sm" disabled={busy || (!pluginPath.trim() && !gitUrl.trim())}
              onClick={installPlugin}>
              {busy ? "安装中…" : "安装"}
            </button>
          </>
        }
      >
        <div className="market-form">
          <div className="market-form-row">
            <label>本地目录（需包含 plugin.json）</label>
            <div className="market-form-inline">
              <Input placeholder="例如 D:\\plugins\\my-plugin" value={pluginPath} readOnly={busy}
                onChange={(e) => { setPluginPath(e.target.value); setGitUrl(""); }} />
              <button className="btn btn-ghost btn-sm" disabled={busy} onClick={() => void pickDir(v=>{setPluginPath(v);setGitUrl("");})}>
                <IconFolder size={13} /> 选择
              </button>
            </div>
          </div>
          <div className="market-form-row">
            <label>或 Git 仓库地址</label>
            <Input placeholder="例如 https://github.com/user/plugin.git" value={gitUrl} readOnly={busy}
              onChange={(e) => { setGitUrl(e.target.value); setPluginPath(""); }} />
          </div>
        </div>
      </Modal>
    );
  }

  if (which === "skill") {
    return (
      <Modal
        open
        onClose={cancel}
        title="导入技能"
        subtitle="支持本地目录 / 单个 Markdown、云端技能仓库（Git），以及扫描本机已装技能"
        width={620}
        footer={
          <>
            <button className="btn btn-ghost btn-sm" disabled={busy} onClick={cancel}>取消</button>
            <button className="btn btn-primary btn-sm" disabled={busy || (!skillPath.trim() && !repoUrl.trim())}
              onClick={importSkill}>
              {busy ? "处理中…" : "导入"}
            </button>
          </>
        }
      >
        <div className="market-form">
          <div className="market-form-row">
            <label>本地路径（目录或 .md 文件）</label>
            <div className="market-form-inline">
              <Input placeholder="例如 D:\\skills 或 D:\\skills\\review.md" value={skillPath} readOnly={busy}
                onChange={(e) => { setSkillPath(e.target.value); setRepoUrl(""); }} />
              <button className="btn btn-ghost btn-sm" disabled={busy} onClick={() => void pickDir(v=>{setSkillPath(v);setRepoUrl("");})}>
                <IconFolder size={13} /> 选择
              </button>
            </div>
          </div>
          <div className="market-form-row">
            <label>导入方式</label>
            <div className="market-chips">
              <button type="button" className={"market-chip" + (skillMode === "link" ? " on" : "")}
                disabled={busy} onClick={() => setSkillMode("link")}>链接（不复制文件）</button>
              <button type="button" className={"market-chip" + (skillMode === "copy" ? " on" : "")}
                disabled={busy} onClick={() => setSkillMode("copy")}>复制到应用目录</button>
            </div>
          </div>
          <div className="market-form-row">
            <label>或云端技能仓库（Git 地址）</label>
            <Input placeholder="例如 https://github.com/user/skills.git" value={repoUrl} readOnly={busy}
              onChange={(e) => { setRepoUrl(e.target.value); setSkillPath(""); }} />
          </div>
          <div className="market-form-actions">
            <button className="btn btn-ghost btn-sm" disabled={busy}
              onClick={scanSkills}>
              <IconRefresh size={13} /> 扫描本机技能目录
            </button>
          </div>
        </div>
      </Modal>
    );
  }

  const scanConnectors=()=>void run(async()=>{
    if(mcpPending)return false;
    setMcpError(null);
    const candidates = await api.scanMcpServers();
    if(!Array.isArray(candidates))throw Error();
    if (candidates.length === 0) { toast.info("本机未发现可导入的 MCP 配置"); return false; }
    let n = 0;
    try{for (const c of candidates) {
      const saved=await api.createMcpServer({
        name: c.name, transport: c.transport, command: c.command || undefined,
        args: c.args, env: c.env || undefined, url: c.url || undefined,
        is_active: false, path: c.source_path || undefined,
      });
      acceptServer(saved,c.name);
      n += 1;
    }}catch{
      return incomplete(n);
    }
    toast.success(`已从本机配置导入 ${n} 个连接器（默认未启用）`);
  });
  const editConnector=(value:string)=>{setMcpJson(value);setMcpError(null);setMcpPending(false);};
  if(render)return render({which,loading:busy,pending:mcpPending,json:mcpJson,error:mcpError,
    edit:editConnector,cancel:onClose,submit:()=>void run(importMcpJson),scan:scanConnectors});
  return (
    <Modal
      open
      onClose={cancelConnector}
      title="添加连接器"
      subtitle="支持粘贴标准 mcpServers JSON、扫描本机已配置的 MCP 服务器"
      width={640}
      footer={
        <>
          <button className="btn btn-ghost btn-sm" disabled={busy} onClick={cancelConnector}>取消</button>
          {scanPrompt?<button className="btn btn-primary btn-sm" disabled={busy||mcpPending}
            onClick={()=>{setScanPrompt(false);scanConnectors();}}>继续</button>:<button className="btn btn-primary btn-sm" disabled={busy || mcpPending || !mcpJson.trim()}
            onClick={() => void run(importMcpJson)}>
            {busy ? "导入中…" : "确认导入"}
          </button>}
        </>
      }
    >
      <div className="market-form">
        <div className="market-form-row">
          <label>MCP JSON 配置</label>
          <Textarea rows={8} className="market-json" placeholder={'{\n  "mcpServers": {\n    "server-name": { "command": "npx", "args": ["-y", "some-mcp"] }\n  }\n}'}
            ref={mcpInput} value={mcpJson} readOnly={busy||scanPrompt} aria-label="MCP JSON 配置"
            aria-invalid={!!mcpError && !mcpPending} aria-describedby={mcpError ? mcpErrorId : undefined}
            onChange={(e) => editConnector(e.target.value)} />
          {mcpError && <div className="market-form-error" id={mcpErrorId} role="alert">{mcpError}</div>}
        </div>
        <div className="market-form-actions">
          {scanPrompt&&<p role="status">将读取本机配置并导入连接器。当前粘贴内容不会提交，继续吗？</p>}
          <button className="btn btn-ghost btn-sm" disabled={busy || mcpPending || scanPrompt}
            onClick={()=>setScanPrompt(true)}>
            <IconRefresh size={13} /> 扫描本机 MCP 配置
          </button>
        </div>
      </div>
    </Modal>
  );
}
