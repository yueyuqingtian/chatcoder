/** plan-20261213-composer-resources：常规/协作共用上传、粘贴与附件芯片；扩展按接收人选择。 */
import { lazy, Suspense, useEffect, useRef, useState, type ClipboardEvent, type DragEvent } from "react";
import type { AttachmentInfo } from "../../api/client";
import { resolveDroppedDir, splitDroppedEntries, type DroppedEntry } from "../../utils/dirDrop";
import { AttachmentFailures, ComposerAttachments, uploadComposerFiles } from "../chat/ComposerAttachments";
import { getPastedFiles } from "../chat/composerPaste";
import { FileIcon } from "../iconkit/FileIcon";
import { IconPaperclip, IconPuzzle } from "../icons";
import { Button, Dialog, Input, Popover, Tooltip } from "../ui";
import { Avatar, icon } from "./Common";
import {
  EMPTY_RESOURCES, extensionKey, toggleRecipient,
  type ExtensionChoice, type ExtensionOption, type ResourceDraft,
} from "./inputResources";
import { names, type Agent, type Round, type SessionRefItem } from "./model";
import { botApi, useBot } from "./store";
import "./composer-resources.css";

// 同一会话连续拖放、粘贴时按用户操作顺序提交；切换会话不会互相阻塞。
const uploadTails = new Map<number, Promise<void>>();

const ResourcePreview = lazy(() => import("../panel/ResourcePreview"));

export function useResourceInput(id: number, projectPath?: string) {
  const draft = useBot((s) => s.resources[id] ?? EMPTY_RESOURCES);
  const [dragOver, setDragOver] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);
  const update = (fn: (current: ResourceDraft) => ResourceDraft) => useBot.getState().updateResources(id, fn);

  async function add(files: File[], dirs: DroppedEntry[] = []) {
    if (!files.length && !dirs.length) return;
    update((d) => ({ ...d, pending: d.pending + 1 }));
    const previous = uploadTails.get(id);
    let finish!: () => void;
    const done = new Promise<void>((resolve) => { finish = resolve; });
    uploadTails.set(id, done);
    try {
      if (previous) await previous;
      const { uploaded, failures } = await uploadComposerFiles(files);
      for (const { entry, file } of dirs) {
        if (!entry) continue;
        try {
          const absolute = await resolveDroppedDir(entry as FileSystemDirectoryEntry, file);
          const normalize = (p: string) => p.replace(/\\/g, "/").replace(/\/+$/, "");
          const root = normalize(projectPath || "");
          const path = normalize(absolute);
          const key = (p: string) => /^[A-Za-z]:/.test(p) ? p.toLowerCase() : p;
          if (!root || !(key(path) + "/").startsWith(key(root) + "/")) {
            throw new Error("仅可引用当前执行主机项目内的文件夹");
          }
          const relative = path.slice(root.length + 1) || ".";
          const refs = useBot.getState().refs[id] ?? [];
          if (!refs.some((item) => item.path === relative)) {
            useBot.getState().setRefs(id, [...refs, { path: relative, name: entry.name }]);
          }
        } catch (error) {
          failures.push(entry.name + "：" + (error instanceof Error ? error.message : "无法定位文件夹"));
        }
      }
      update((d) => ({ ...d, attachments: [...d.attachments, ...uploaded], failures: [...d.failures, ...failures] }));
    } finally {
      finish();
      if (uploadTails.get(id) === done) uploadTails.delete(id);
      update((d) => ({ ...d, pending: d.pending - 1 }));
    }
  }

  const drop = {
    onDragOver(e: DragEvent<HTMLDivElement>) {
      if (!Array.from(e.dataTransfer.types).includes("Files")) return;
      e.preventDefault();
      e.stopPropagation();
      e.dataTransfer.dropEffect = "copy";
      setDragOver(true);
    },
    onDragLeave(e: DragEvent<HTMLDivElement>) {
      if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragOver(false);
    },
    onDrop(e: DragEvent<HTMLDivElement>) {
      setDragOver(false);
      const { files, dirs } = splitDroppedEntries(e.dataTransfer);
      if (!files.length && !dirs.length) return;
      e.preventDefault();
      e.stopPropagation();
      void add(files, dirs);
    },
  };
  function paste(e: ClipboardEvent<HTMLTextAreaElement>) {
    const files = getPastedFiles(e.clipboardData);
    if (!files.length) return;
    e.preventDefault();
    void add(files);
  }

  return { draft, dragOver, drop, paste, fileInput, add, update };
}

type ResourceInput = ReturnType<typeof useResourceInput>;

function AttachmentStrip({ files, uploading, onRemove }: {
  files: AttachmentInfo[];
  uploading?: boolean;
  onRemove?: (index: number) => void;
}) {
  const [preview, setPreview] = useState<AttachmentInfo | null>(null);
  return <>
    <ComposerAttachments files={files} uploading={uploading} sessionId={null} onRemove={onRemove} onPreview={setPreview} />
    {preview && <Dialog open title={preview.filename} width={940} onClose={() => setPreview(null)}>
      <div className="co-resource-preview">
        <Suspense fallback={<span role="status">正在打开附件…</span>}>
          <ResourcePreview source={{ source: "upload", file_id: preview.file_id, filename: preview.filename }} showName={false} />
        </Suspense>
      </div>
    </Dialog>}
  </>;
}

function ExtensionChip({ item, onRemove, stale }: {
  item: ExtensionChoice;
  onRemove?: () => void;
  stale?: boolean;
}) {
  const to = item.agents.map((agent) => names[agent]).join("、");
  const type = item.kind === "skill" ? "技能" : "MCP";
  return <span className={"co-ref-chip co-ext-chip" + (stale ? " is-invalid" : "")}>
    {icon(item.kind === "skill" ? "bulb" : "api", 14)}
    <Tooltip content={type + " · " + item.label + " → " + to}>
      <span className="co-clip">{item.label}</span>
    </Tooltip>
    <span className="co-ext-faces" aria-label={"接收成员：" + to}>
      {item.agents.map((a) => <Avatar key={a} agent={a} size={14} />)}
    </span>
    {onRemove && <Button size="xs" variant="ghost" iconOnly icon={icon("close", 11)}
      aria-label={"移除" + type + " " + item.label} onClick={onRemove} />}
  </span>;
}

function SessionRefChip({ item, onRemove }: { item: SessionRefItem; onRemove?: () => void }) {
  const kindLabel = item.kind === "collaboration" ? "协作会话" : "常规会话";
  return (
    <span className="co-ref-chip co-session-chip">
      {icon(item.kind === "collaboration" ? "team" : "message", 13)}
      <Tooltip content={`引用${kindLabel} · ${item.title}${item.project_name ? `（${item.project_name}）` : ""}`}>
        <span className="co-clip">{item.title}</span>
      </Tooltip>
      {onRemove && (
        <Button
          size="xs"
          variant="ghost"
          iconOnly
          icon={icon("close", 11)}
          aria-label={`移除引用会话 ${item.title}`}
          onClick={onRemove}
        />
      )}
    </span>
  );
}

export function CollabSentResources({ row }: { row: Round }) {
  if (!row.resources) return null;
  const { attachments, extensions, project_refs, session_refs = [] } = row.resources;
  return <div className="co-sent-resources">
    <AttachmentStrip files={attachments} />
    {project_refs.map((file) => <Tooltip content={file.path} key={file.path}>
      <span className="co-ref-chip"><FileIcon name={file.name} size={13} /><span className="co-clip">{file.name}</span></span>
    </Tooltip>)}
    {session_refs.map((s) => <SessionRefChip key={`${s.kind}:${s.id}`} item={s} />)}
    {extensions.map((ext) => <ExtensionChip key={extensionKey(ext)} item={ext} />)}
  </div>;
}

export function ResourceChips({ input: { draft, update }, targets, issue }: {
  input: ResourceInput; targets: Agent[]; issue: string;
}) {
  const { attachments, pending, extensions, session_refs = [], failures } = draft;
  return <div className="co-resource-draft">
    <AttachmentStrip files={attachments} uploading={pending > 0}
      onRemove={(i) => update((d) => ({ ...d, attachments: d.attachments.filter((f) => f !== attachments[i]) }))} />
    {(extensions.length > 0 || session_refs.length > 0) && <div className="co-refs-strip">
      {session_refs.map((s) => (
        <SessionRefChip
          key={`${s.kind}:${s.id}`}
          item={s}
          onRemove={() =>
            update((d) => ({
              ...d,
              session_refs: (d.session_refs ?? []).filter((x) => !(x.kind === s.kind && x.id === s.id)),
            }))
          }
        />
      ))}
      {extensions.map((item) => <ExtensionChip key={extensionKey(item)} item={item}
        stale={item.agents.some((a) => !targets.includes(a))}
        onRemove={() => update((d) => ({ ...d, extensions: d.extensions.filter((ext) => ext !== item) }))} />)}
    </div>}
    <AttachmentFailures failures={failures}
      onRemove={(i) => update((d) => ({ ...d, failures: d.failures.filter((_, j) => j !== i) }))} />
    {issue && !pending && !failures.length && <div className="co-resource-failure" role="alert">{issue}</div>}
  </div>;
}

function ExtensionMenu({ targets, input: { draft, update }, onClose }: {
  targets: Agent[]; input: ResourceInput; onClose: () => void;
}) {
  const [options, setOptions] = useState<ExtensionOption[] | null>(null);
  const [kind, setKind] = useState<ExtensionChoice["kind"]>("skill");
  const [query, setQuery] = useState("");
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);
  const list = useRef<HTMLDivElement>(null);
  const selected = draft.extensions.filter((item) => item.kind === kind);
  const limit = kind === "skill" ? 3 : 4;

  useEffect(() => {
    let live = true;
    setError("");
    void botApi.resources().then((items) => { if (live) setOptions(items); })
      .catch((reason) => { if (live) setError(String(reason)); });
    return () => { live = false; };
  }, [attempt]);

  const hits = options?.filter((option) => option.kind === kind &&
    (option.label + " " + option.name).toLowerCase().includes(query.trim().toLowerCase()));
  return <>
    <div className="co-ext-head">
      {(["skill", "mcp"] as const).map((tab) => <Button key={tab} size="sm" variant={kind === tab ? "subtle" : "ghost"}
        aria-pressed={kind === tab} icon={icon(tab === "skill" ? "bulb" : "api", 14)}
        onClick={() => { setKind(tab); setQuery(""); }}>{tab === "skill" ? "技能" : "MCP"}</Button>)}
      <span className="co-grow" />
      <small>{selected.length} / {limit}</small>
      <Button size="xs" variant="ghost" onClick={onClose}>完成</Button>
    </div>
    <Input autoFocus size="sm" aria-label="搜索技能或 MCP" value={query} clearable
      placeholder={kind === "skill" ? "搜索已启用的技能" : "搜索已启用的连接器"}
      onChange={(e) => setQuery(e.target.value)}
      onKeyDown={(e) => {
        if (e.key === "ArrowDown" && !e.nativeEvent.isComposing) {
          e.preventDefault();
          list.current?.querySelector<HTMLButtonElement>("button:not(:disabled)")?.focus();
        }
      }} />
    <div ref={list} className="co-ext-list" aria-busy={!options && !error}>
      {error ? <div role="alert" className="co-resource-failure">{error}
        <Button size="xs" variant="ghost" onClick={() => setAttempt((n) => n + 1)}>重试</Button>
      </div> : !hits ? <small className="co-file-empty">载入中…</small>
        : !hits.length ? <small className="co-file-empty">{query ? "没有匹配项" : "请先在设置 → 扩展管理中启用"}</small> : null}
      {hits?.map((item) => {
        const picked = selected.find((ext) => extensionKey(ext) === extensionKey(item));
        return <div key={extensionKey(item)} className="co-ext-row">
          <div className="co-ext-caption">
            <strong>{item.label}</strong>
            <small>{item.hint}</small>
          </div>
          <div className="co-ext-targets">
            {targets.map((agent) => {
              const checked = Boolean(picked?.agents.includes(agent));
              const available = item.agents.includes(agent);
              const full = !picked && selected.length >= limit;
              const label = !available ? "当前接收端不支持此扩展" : full ? "本轮引用已达上限" : checked ? "取消转交" : "本轮转交";
              return <Tooltip key={agent} content={names[agent] + " · " + label}>
                <Button size="xs" variant={checked ? "subtle" : "ghost"} aria-pressed={checked}
                  aria-label={item.label + " → " + names[agent]} disabled={(!available || full) && !checked}
                  onClick={() => update((d) => ({ ...d, extensions: toggleRecipient(d.extensions, item, agent) }))}>
                  <Avatar agent={agent} size={14} />
                  <span>{names[agent]}</span>
                  {checked && icon("check", 12)}
                </Button>
              </Tooltip>;
            })}
          </div>
        </div>;
      })}
    </div>
    <small className="co-ext-note">{kind === "skill" ? "点击成员，仅向该成员发送本轮技能说明，不安装技能。"
      : "点击成员，本轮引用本机工具或转交免密地址。接收端仍需支持该协议，不同步账号。"}</small>
  </>;
}

export function ResourceActions({ input, targets, onOpen }: {
  input: ResourceInput; targets: Agent[]; onOpen: () => void;
}) {
  const trigger = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const extCount = input.draft.extensions.length;
  return <>
    <input ref={input.fileInput} type="file" hidden multiple aria-label="选择附件"
      onChange={(e) => { void input.add(Array.from(e.target.files ?? [])); e.target.value = ""; }} />
    <Tooltip content="添加图片或附件 · 支持粘贴截图、拖放文件，单文件 ≤ 10 MB">
      <Button size="sm" variant="ghost" iconOnly aria-label="添加附件" icon={<IconPaperclip size={16} />}
        onClick={() => { setOpen(false); onOpen(); input.fileInput.current?.click(); }} />
    </Tooltip>
    <Tooltip content={extCount ? `技能与 MCP · 已选 ${extCount} 项` : "技能与 MCP · 按成员选择"}>
      <Button
        ref={trigger}
        size="sm"
        variant={open || extCount > 0 ? "subtle" : "ghost"}
        iconOnly={extCount === 0}
        className={extCount > 0 ? "cc-chip co-tb-counted" : undefined}
        icon={<IconPuzzle size={16} />}
        aria-expanded={open}
        aria-label="技能与 MCP"
        onClick={() => { onOpen(); setOpen(!open); }}
      >
        {extCount > 0 ? <span className="co-tb-count">{extCount}</span> : null}
      </Button>
    </Tooltip>
    <Popover open={open} onClose={() => setOpen(false)} ignoreRefs={[trigger]} aria-label="按成员添加技能与 MCP"
      className="co-picker co-ext-pop" placement="top-start">
      <ExtensionMenu targets={targets} input={input} onClose={() => { setOpen(false); trigger.current?.focus(); }} />
    </Popover>
  </>;
}
