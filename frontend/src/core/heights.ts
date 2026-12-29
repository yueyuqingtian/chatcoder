/** 历史渲染行的分桶估高快照。未知行的估计只能在贴底时整批换代。
 * 同一页面下改一像素而不通知虚拟器，可能在下次落库时累积成数千像素漂移。
 */
export type HeightBucket = "turn" | "standalone" | "stream" | "trailing";
export type Heights = Readonly<Record<HeightBucket, number>>;

export function calibrate(previous: Heights, samples: Record<HeightBucket, number[]>, following: boolean): Heights {
  if (!following) return previous;
  let next: Record<HeightBucket, number> | undefined;
  for (const key of Object.keys(samples) as HeightBucket[]) {
    const sizes = samples[key].filter(value => Number.isFinite(value) && value > 0);
    if (sizes.length < 2) continue;
    sizes.sort((a, b) => a - b);
    const median = Math.round(sizes[Math.floor(sizes.length / 2)]);
    if (Math.abs(median - previous[key]) < 4) continue;
    next ??= { ...previous };
    next[key] = median;
  }
  return next ?? previous;
}
