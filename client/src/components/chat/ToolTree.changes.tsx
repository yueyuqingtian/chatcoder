import { useEffect, useMemo, useState } from "react";
import { api } from "../../api/client";
import { Tooltip } from "../ui/Tooltip";
import { IconCopy } from "../icons";
import { countDiffLines, simpleLineDiff } from "./ToolTree.shared";

/** v19: 内联 diff 块（写操作行展开内容）。
 *
 *  plan-89-387: 传 call_key 拉取「本次编辑」的 diff——同一轮内同文件多次编辑时，
 *  每次展开只展示本次变更（此前服务端按 turn+path 聚合，多次展开见同一份累积 diff）；
 *  老记录无 call_key 时服务端回退整轮累积口径，头部会标注「该轮累计」。
 *  v7(H): 运行中记录尚未落库（404）或无 turn 信息时，用调用参数兜底展示本次编辑内容。
 *
 *  plan-522-2209 R10：diff 区**不**套 ClampBlock，只把文案收敛成同一句式。依据是数据来源不同：
 *  `ClampBlock` 拿到的文本是完整的，它自己数行、自己切头尾，标注的总量可信；
 *  而这里收到的 `lines` 已经由后端裁过（`rollback_service.py` 的 `_MAX_DIFF_LINES_RENDER`，
 *  超出只下发前 4000 行并置 `truncated`），前端的「总行数」只剩已下发的那部分——
 *  再让 ClampBlock 折一遍，既折不出真正的尾部结论，还会把「已下发行数」当成总量标注，反而失真。
 *  正确做法是让后端负责截断、前端只如实说明「其余未下发」，两种截断各归其位。 */
function InlineDiff({ turnId, path, callKey, fallbackLines, onStat }: {
  turnId: number | null;
  path: string;
  callKey?: string;
  fallbackLines?: Array<{ type: "add" | "del" | "ctx"; text: string }> | null;
  /** plan-89-387: 加载完成后回报本次变更行数（行上缺 changeStat 时回填展示） */
  onStat?: (stat: { additions: number; deletions: number }) => void;
}) {
  const [state, setState] = useState<
    | { kind: "loading" }
    | { kind: "error"; msg: string }
    | {
        kind: "ok";
        lines: Array<{ type: "add" | "del" | "ctx"; text: string }>;
        truncated: boolean;
        additions: number;
        deletions: number;
        /** true=本次编辑口径；false=整轮累积（老记录无 call_key） */
        singleEdit: boolean;
        /** 口径说明（二进制降级、参数兜底等） */
        note: string | null;
      }
  >({ kind: "loading" });
  useEffect(() => {
    let cancelled = false;
    const fb = fallbackLines && fallbackLines.length > 0 ? fallbackLines : null;
    /** 记录缺失时用调用参数兜底渲染，避免「展开空白」；返回是否已兜底 */
    const showFallback = (note: string): boolean => {
      if (!fb) return false;
      const c = countDiffLines(fb);
      setState({
        kind: "ok", lines: fb, truncated: false,
        additions: c.additions, deletions: c.deletions, singleEdit: true, note,
      });
      onStat?.({ additions: c.additions, deletions: c.deletions });
      return true;
    };
    if (turnId == null) {
      if (!showFallback("无写盘记录，展示调用参数中的本次编辑内容")) {
        setState({ kind: "error", msg: "该调用没有写盘记录（可能未成功执行）" });
      }
      return;
    }
    setState({ kind: "loading" });
    api.getFileDiff(turnId, path, callKey)
      .then((d) => {
        if (cancelled) return;
        // 行级 diff 优先（服务端 SequenceMatcher 预计算，与徽标 +N -M 同源一致）。
        // plan-20261019-diff: 统计必须跟着「实际渲染来源」走——旧实现即使回退到参数
        // 兜底 diff，仍沿用服务端 additions/deletions（二进制/大文件时为 0），
        // 于是出现「摘要 +0 -0、展开却有一行新增」。
        const serverLines = d.lines && d.lines.length > 0
          ? d.lines.map((l) => ({ type: l.type as "add" | "del" | "ctx", text: l.text }))
          : null;
        const usingFallback = !serverLines && d.before == null && d.after == null && !!fb;
        const rendered = serverLines
          ?? (usingFallback ? fb! : simpleLineDiff(d.before ?? "", d.after ?? ""));
        const counted = countDiffLines(rendered);
        // 服务端给了非零统计且渲染的是服务端 lines：以服务端为准（截断时也是全量统计）；
        // 其余情况（参数兜底 / 旧记录 0/0）一律按实际渲染行统计，保证摘要与展开一致。
        const serverAdds = d.additions ?? 0;
        const serverDels = d.deletions ?? 0;
        const trustServer = !!serverLines && (serverAdds > 0 || serverDels > 0);
        const adds = trustServer ? serverAdds : counted.additions;
        const dels = trustServer ? serverDels : counted.deletions;
        setState({
          kind: "ok",
          lines: rendered,
          truncated: d.truncated,
          additions: adds,
          deletions: dels,
          singleEdit: d.single_edit === true,
          note: usingFallback ? "展示调用参数中的本次编辑内容" : (d.reason ?? null),
        });
        onStat?.({ additions: adds, deletions: dels });
      })
      .catch((e) => {
        if (cancelled) return;
        if (!showFallback("写盘记录尚未落库，展示调用参数中的本次编辑内容")) {
          const raw = String(e);
          setState({
            kind: "error",
            msg: raw.includes("无此文件的写盘记录")
              ? "本次调用未产生写盘记录（编辑未成功或尚未落库）"
              : raw,
          });
        }
      });
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [turnId, path, callKey, fallbackLines]);
  if (state.kind === "loading") return <pre className="tc-plain">加载变更…</pre>;
  if (state.kind === "error") return <pre className="tc-plain">变更加载失败：{state.msg}</pre>;
  return (
    <div className="tc-diff-wrap cv">
      {/* plan-flow-redesign：去掉与外层工具行重复的文件名和 +N -M 头部，仅在有特殊口径说明时保留一行提示 */}
      {state.note && (
        <div className="tc-diff-head cv-head">
          <Tooltip content={state.note} side="top"><span className="tc-diff-note">{state.note}</span></Tooltip>
        </div>
      )}
      {state.lines.length > 0 ? (
        <pre className="tc-diff">
          {state.lines.map((l, i) => (
            <div key={i} className={`tc-diff-line ${l.type}`}><span className="cv-ln">{l.type === "add" ? "+" : l.type === "del" ? "−" : ""}</span><code className="cv-code">{l.text || " "}</code></div>
          ))}
        </pre>
      ) : state.note ? null : (
        // 有口径说明（二进制 / 已删除等）时说明本身已交代原因，不再重复一行「无文本变更」
        <div className="tc-diff-empty">本次无文本变更</div>
      )}
      {/* plan-522-2209 R10：文案收敛到 ClampBlock 的「显示 前 N 行」口径。
          diff 不走 ClampBlock 的理由见 InlineDiff 顶部注释：全量行数只有后端知道，
          交给 ClampBlock 会把「已下发的行数」当成总量标注，反而失真。
          这里**不写「共 M 行」也不写「其余未下发」**——后端的 truncated 有两种来源
          （变更行数 > 2000 只置标记、下发行数 > 4000 才真裁剪），前端分不清是哪一种，
          所以只陈述确定的显示行数，把风险如实说明。 */}
      {state.truncated && (
        <div className="tc-diff-trunc">显示 前 {state.lines.length} 行（变更过大，行级 diff 可能不完整）</div>
      )}
    </div>
  );
}

/** plan-282-1441（#7）：数据库工具结果的结构化呈现。
 *
 * 为什么单独做：MCP 工具输出是纯文本，用户难以从中核对"到底执行了什么"。
 * 这里把三样东西清楚分开：
 *   ① 语句（语法高亮的等宽块，可直接复制）
 *   ② 执行摘要（连接、耗时、影响行数 / 返回行数）
 *   ③ 结果表格（前 N 行，超出提示）
 * 语句从调用参数 `args.sql` 取（比从文本里正则抠更可靠）。
 */
function SqlResultView({ tool, args, output }: {
  tool: string;
  args: Record<string, unknown>;
  output: string | null | undefined;
}) {
  const sql = typeof args.sql === "string" ? args.sql : "";
  /** 从工具文本输出里解析摘要行与 markdown 结果表（内置 MCP 的输出格式是稳定的） */
  const parsed = useMemo(() => {
    const text = output ?? "";
    const elapsed = /耗时\s*(\d+)\s*ms/.exec(text)?.[1] ?? null;
    const affected = /影响\s*([\d?]+)\s*行/.exec(text)?.[1] ?? null;
    const conn = /连接\s+([^（(]+)[（(]([\w]+)[）)]/.exec(text);
    // markdown 表格 → 行列
    const lines = text.split("\n");
    const tableStart = lines.findIndex((l) => l.trim().startsWith("|"));
    let columns: string[] = [];
    const rows: string[][] = [];
    if (tableStart >= 0 && lines[tableStart + 1]?.includes("---")) {
      columns = lines[tableStart].split("|").slice(1, -1).map((s) => s.trim());
      for (let i = tableStart + 2; i < lines.length; i++) {
        const l = lines[i].trim();
        if (!l.startsWith("|")) break;
        rows.push(l.split("|").slice(1, -1).map((s) => s.trim()));
      }
    }
    return { elapsed, affected, conn: conn ? { name: conn[1].trim(), kind: conn[2] } : null, columns, rows };
  }, [output]);

  const denied = /⛔|被拒绝/.test(output ?? "");
  const opLabel = tool === "db_query" ? "查询"
    : tool === "db_execute" ? "数据变更"
    : tool === "db_ddl" ? "结构变更"
    : tool === "db_schema" ? "读取表结构"
    : "数据库操作";

  return (
    <div className={`tc-sql${denied ? " denied" : ""}`}>
      <div className="tc-sql-head">
        <span className={`tc-sql-op${tool === "db_ddl" ? " danger" : ""}`}>{opLabel}</span>
        {parsed.conn && <span className="tc-sql-conn">{parsed.conn.name}（{parsed.conn.kind}）</span>}
        {parsed.elapsed && <span className="tc-sql-meta">{parsed.elapsed}ms</span>}
        {parsed.affected != null && <span className="tc-sql-meta">影响 {parsed.affected} 行</span>}
        {parsed.rows.length > 0 && <span className="tc-sql-meta">{parsed.rows.length} 行结果</span>}
      </div>
      {sql && (
        <pre className="tc-sql-code">
          <code>{sql}</code>
          <Tooltip content="复制语句">
            <button className="tc-sql-copy" type="button" aria-label="复制语句"
              onClick={() => { void navigator.clipboard?.writeText(sql); }}>
              <IconCopy size={11} />
            </button>
          </Tooltip>
        </pre>
      )}
      {parsed.columns.length > 0 && (
        <div className="tc-sql-table-wrap">
          <table className="tc-sql-table">
            <thead>
              <tr>{parsed.columns.map((c, i) => <th key={i}>{c}</th>)}</tr>
            </thead>
            <tbody>
              {parsed.rows.slice(0, 30).map((r, ri) => (
                <tr key={ri}>{r.map((c, ci) => <td key={ci}>{c}</td>)}</tr>
              ))}
            </tbody>
          </table>
          {parsed.rows.length === 0 && <div className="tc-sql-empty">（无数据）</div>}
        </div>
      )}
      {/* 被权限拒绝 / 出错时，把原因原样展示（不吞掉） */}
      {denied && <div className="tc-sql-denied">{output}</div>}
    </div>
  );
}

export { InlineDiff, SqlResultView };
