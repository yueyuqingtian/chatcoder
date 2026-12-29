import { useRef, useState, useEffect } from "react";
import { IconRingProgress } from "../icons";
import { useChatStore, type UsageDetail } from "../../store/chat";
import { formatK } from "./ComposerCore.shared";

/** plan-282-1421（第10项）：上下文占用圆环 + 浮层重做。
 *
 * 相对旧实现的改动（对齐参考图 6）：
 *  - **hover/focus 即显示**（不再需要点击）；点击可"钉住"以便移入浮层查看细节；
 *  - **两档信息**：基础态只给「上下文容量 used/window（pct%）」+ 进度条 + 「平均缓存命中率」；
 *    详细态（拿到供应商真实数据：source=api_last 或带 breakdown）才追加实时缓存率、
 *    输入/输出/思考输出拆分与分项 breakdown；
 *  - **压缩中**不再显示文字徽标，圆环自身变旋转加载弧；
 *  - 尺寸迭代：26 → 20px（与其他图标同视觉重量）→ 10px（用户嫌大，缩半）
 *    → **16px（10px 看不清，回调；描边同步 1.5px）**。
 */
function UsageRing({
  pct,
  usage,
  compacting,
}: {
  pct: number;
  usage: UsageDetail | null;
  compacting?: boolean;
}) {
  /** 鼠标在浮层/圆环上时为 true */
  const [hovering, setHovering] = useState(false);
  /** 点击钉住（允许鼠标移入浮层内部滚动查看） */
  const [pinned, setPinned] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);
  const cacheTotals = useChatStore((s) => s.usageCacheTotals);

  const open = (hovering || pinned) && !!usage;

  const color = compacting
    ? "var(--warning)"
    : pct > 80
    ? "var(--error)"
    : pct > 50
    ? "var(--warning)"
    : "var(--success)";

  /** 平均缓存命中率（本任务内累计口径；样本不足时不展示） */
  const avgCacheRate = cacheTotals.samples > 0 && cacheTotals.inputSum > 0
    ? Math.round((cacheTotals.cachedSum / cacheTotals.inputSum) * 100)
    : null;

  // 点击外部关闭"钉住"
  useEffect(() => {
    if (!pinned) return;
    const handler = (e: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) setPinned(false);
    };
    document.addEventListener("mousedown", handler);
    return () => document.removeEventListener("mousedown", handler);
  }, [pinned]);

  // 切换会话/收起时复位钉住态
  useEffect(() => {
    if (!usage) setPinned(false);
  }, [usage]);

  return (
    <div
      className="composer-usage-ring-wrap"
      ref={wrapRef}
      onMouseEnter={() => setHovering(true)}
      onMouseLeave={() => setHovering(false)}
    >
      <button
        className="composer-usage-ring"
        data-compacting={compacting || undefined}
        aria-label={compacting ? "正在整理上下文" : `上下文占用 ${pct}%`}
        aria-expanded={open}
        onClick={() => setPinned((v) => !v)}
        onFocus={() => setHovering(true)}
        onBlur={() => setHovering(false)}
        type="button"
      >
        {/* 压缩中：圆环变旋转加载弧（替代原"压缩中"文字徽标） */}
        <IconRingProgress
          value={pct / 100}
          size={16}
          strokeWidth={1.5}
          loading={Boolean(compacting)}
          trackColor="var(--border)"
          indicatorColor={color}
        />
      </button>

      {open && usage && (
        <div
          className="usage-pop"
          role="tooltip"
          onMouseEnter={() => setHovering(true)}
          onMouseLeave={() => setHovering(false)}
        >
          {/* ── 基础态：容量 + 百分比 + 进度条 + 平均缓存命中率 ── */}
          <div className="usage-pop-head">
            <span className="usage-pop-title">{compacting ? "正在整理上下文" : "上下文容量"}</span>
            <span className="usage-pop-pct">{pct}%</span>
          </div>
          <div className="usage-pop-bar" aria-hidden>
            <span style={{ width: `${Math.min(100, Math.max(0, pct))}%`, background: color }} />
          </div>
          <div className="usage-pop-amount">
            {formatK(usage.total)}k / {formatK(usage.context_window)}k
          </div>
          {/* plan-282-0: 标注占用口径——压缩后本地估算覆盖显示时，明确告知用户
              该数字为估算（真实占用以下一次 API 响应为准），避免"压缩后占用很低"
              的误判（实测估算 14.4% 而真实 69%）。 */}
          {usage.source === "est_after_compact" && (
            <div className="usage-pop-row">
              <span className="usage-pop-key">数据来源</span>
              <span className="usage-pop-val">压缩后估算（下次请求校准）</span>
            </div>
          )}
          {usage.source === "est" && (
            <div className="usage-pop-row">
              <span className="usage-pop-key">数据来源</span>
              <span className="usage-pop-val">本地估算</span>
            </div>
          )}
          <div className="usage-pop-row">
            <span className="usage-pop-key">平均缓存命中率</span>
            <span className="usage-pop-val">{avgCacheRate == null ? "—" : `${avgCacheRate}%`}</span>
          </div>
          {/* plan-282-1434（B3）：浮层瘦身——删除实时缓存命中率、缓存命中、输出、思考输出、
               模型、数据来源与占用构成明细。这些信息要么与"上下文容量"主题无关，
               要么在任务执行之外并不可得；保留的三项（容量/百分比+进度条/平均缓存命中率）
               已能回答"窗口还剩多少、缓存省了多少"这两个核心问题。 */}
        </div>
      )}
    </div>
  );
}

export { UsageRing };
