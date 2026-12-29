import { ChipPort, vueChips } from "../../plugins/ChipPort";
import { api, resolveFileUrl, type AttachmentInfo } from "../../api/client";
import { openGallery } from "../../store/gallery";
import { usePanelStore } from "../../store/panel";
import { FileIcon } from "../iconkit/FileIcon";
import { IconX } from "../icons";
import { Button, Tooltip } from "../ui";

function formatFileSize(bytes?: number): string {
  if (!bytes || !Number.isFinite(bytes) || bytes <= 0) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes >= 100 * 1024 ? 0 : 1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export async function uploadComposerFiles(files: File[]) {
  const uploaded: AttachmentInfo[] = [];
  const failures: string[] = [];
  for (const file of files) {
    try {
      uploaded.push(await api.uploadFile(file));
    } catch (error) {
      failures.push(`${file.name}：${error instanceof Error ? error.message : "上传失败，请重试"}`);
    }
  }
  return { uploaded, failures };
}

export function AttachmentFailures({ failures, onRemove }: {
  failures: string[];
  onRemove: (index: number) => void;
}) {
  if (!failures.length) return null;
  if (vueChips) return <ChipPort view={{kind:"errors", rows:failures, remove:onRemove}}/>;
  return <div className="composer-file-errors" role="alert">
    {failures.map((msg, i) => <div key={msg + i}>
      <span>{msg}</span>
      <Button size="xs" variant="ghost" aria-label={"移除失败项 " + msg} icon={<IconX size={12} />}
        onClick={() => onRemove(i)}>移除失败项</Button>
    </div>)}
  </div>;
}

export function ComposerAttachments({ files, sessionId, uploading, onRemove, onPreview }: {
  files: AttachmentInfo[];
  sessionId: number | null;
  uploading?: boolean;
  onRemove?: (index: number) => void;
  onPreview?: (file: AttachmentInfo) => void;
}) {
  const show = (file: AttachmentInfo) => {
    if (file.type !== "image" && !file.mime_type.startsWith("image/")) {
      if (onPreview) return onPreview(file);
      usePanelStore.getState().openResource({ source: "upload", file_id: file.file_id, filename: file.filename }, sessionId);
      return;
    }
    const images = files.filter((item) => item.type === "image" || item.mime_type.startsWith("image/"));
    openGallery(images.map((item) => ({ url: resolveFileUrl(item.url), name: item.filename, size: item.size })),
      images.indexOf(file));
  };

  if (!files.length && !uploading) return null;
  if (vueChips) return <ChipPort view={{
    kind:"uploads",opening:!!uploading, remove:onRemove, show:i=>show(files[i]),
    rows:files.map(file=>{
      const size=formatFileSize(file.size);
      return {id:file.file_id,name:file.filename,tip:size?file.filename+" · "+size:file.filename,
        image:file.type==="image"||file.mime_type.startsWith("image/")?resolveFileUrl(file.url):undefined};
    }),
  }}/>;
  return (
    <div className="composer-attachments" data-question-control>
      {files.map((file, index) => {
        const sizeText = formatFileSize(file.size);
        const tip = sizeText ? `${file.filename} · ${sizeText}` : file.filename;
        const isImg = file.type === "image" || file.mime_type.startsWith("image/");
        return (
          <div key={file.file_id+":"+index} className={`composer-attach-chip${isImg ? " image" : ""}`}>
            <Tooltip content={tip}>
              <button className="btn-ghost attach-chip-name" type="button" onClick={() => show(file)}>
                {isImg ? <img src={resolveFileUrl(file.url)} alt="" className="attach-chip-thumb" />
                  : <FileIcon name={file.filename} size={14} />}
                <span>{file.filename}</span>
              </button>
            </Tooltip>
            {onRemove && (
              <Tooltip content="移除附件">
                <button className="remove" type="button" aria-label={`移除附件 ${file.filename}`}
                  onClick={() => onRemove(index)}>
                  <IconX size={10} />
                </button>
              </Tooltip>
            )}
          </div>
        );
      })}
      {uploading && <span className="composer-attach-uploading" role="status">附件上传中…</span>}
    </div>
  );
}
