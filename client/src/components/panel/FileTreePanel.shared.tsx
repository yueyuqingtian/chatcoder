import { type GitStatusOut, type PreviewSource } from "../../api/client";
import { type DiffPreview } from "../../store/panel";

function Hit({ text, range }: { text: string; range: [number, number] | null }) {
  if (!range) return <>{text}</>;
  return <>{text.slice(0, range[0])}<mark className="ft-mark">{text.slice(range[0], range[1])}</mark>{text.slice(range[1])}</>;
}

/** plan-20261213-files-unified：复用目录和查看器；房间的选中项、差异与引用不写常规会话桶。 */
export interface CollaborationFilesHost {
  roomId: number;
  projectId: number;
  path: string | null;
  line?: number | null;
  target?: PreviewSource | null;
  requestId: number;
  revision: string;
  diff: DiffPreview | null;
  comparing: boolean;
  status: GitStatusOut | null;
  refresh: () => void;
  select: (path: string | null, target?: PreviewSource) => void;
  reference: (path: string) => void;
}

type FileTreePanelInput = {
  visible?: boolean; sessionId?: number | null; collaboration?: CollaborationFilesHost;
};

export * from "./FileTreePanel.core";
export { Hit };
export type { FileTreePanelInput };
