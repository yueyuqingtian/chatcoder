/** plan-20261216-split-ink：图形可切换到移动均线，原始逐日索引与统计不变。
 * 按所选区间决定默认口径，窗口缩放不能把“日值”悄悄改成不同长度的均值。
 */
export type AverageDays = 1 | 7 | 30;

export function averageDays(keys: readonly string[], hourly: boolean): AverageDays {
  if (hourly || keys.length <= 90) return 1;
  // 异常跨度时 trend 可能只留下后端返回的有值点。日期不连续时不能把 7 个点称作 7 日。
  const start = Date.parse(keys[0] + "T00:00:00Z");
  if (!Number.isFinite(start)) return 1;
  for (let i = 1; i < keys.length; i++) {
    if (Date.parse(keys[i] + "T00:00:00Z") !== start + i * 86400000) return 1;
  }
  return keys.length > 730 ? 30 : 7;
}

/** 包含当天在内的向后窗口。开头不足一窗，按区间内实际经过的天数计算。
 * trend 已经补零的日期仍按一天计；不要跳过空日，也不能用未来值“预测”前面的日期。
 */
export function trailingMean(values: readonly number[], days: AverageDays): readonly number[] {
  if (days === 1) return values;
  let total = 0;
  const means = new Array<number>(values.length);
  for (let i = 0; i < values.length; ++i) {
    total += values[i];
    if (i >= days) total -= values[i - days];
    means[i] = total / Math.min(i + 1, days);
  }
  return means;
}

export function peakValue(values: readonly number[]) {
  let peak = 1;
  for (const value of values) if (value > peak) peak = value;
  return peak;
}

/** SVG 坐标按 0.01 个视图单位记录。仅压缩图形字符串，不修改任何统计值。 */
export function linePoints(values: readonly number[], step: number, y: (value: number) => number) {
  return values.map((v, i) => (step * (i + .5)).toFixed(2) + "," + y(v).toFixed(2)).join(" ");
}
