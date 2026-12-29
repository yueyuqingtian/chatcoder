import type { Row } from "./records";

/** 将已测高度映射到前缀和。每次流式改行 O(log n)，仅前插/换会话时整体重排。 */
export class Heights {
  readonly rows: readonly Row[];
  readonly indices = new Map<string, number>();
  private readonly values: Float64Array;
  private readonly tree: Float64Array;
  constructor(rows: readonly Row[], known: ReadonlyMap<string, number>) {
    this.rows = rows;
    this.values = new Float64Array(rows.length);
    this.tree = new Float64Array(rows.length + 1);
    for (let i = 0; i < rows.length; i++) {
      const item = rows[i];
      this.indices.set(item.key, i);
      const size = known.get(item.key) || (item.turn ? 182 : 80);
      this.values[i] = size;
      const k = i + 1, next = k + (k & -k);
      this.tree[k] += size;
      if (next < this.tree.length) this.tree[next] += this.tree[k];
    }
  }
  measure(index: number, size: number) {
    if (index < 0 || index >= this.values.length || !Number.isFinite(size) || size < 1) return false;
    const delta = size - this.values[index];
    if (Math.abs(delta) < .25) return false;
    this.values[index] = size;
    for (let i = index + 1; i < this.tree.length; i += i & -i) this.tree[i] += delta;
    return true;
  }
  sizeAt(index: number) {
    return index >= 0 && index < this.values.length ? this.values[index] : 0;
  }
  before(index: number) {
    let sum = 0;
    for (let k = Math.min(index, this.values.length); k > 0; k -= k & -k) sum += this.tree[k];
    return sum;
  }
  at(offset: number) {
    let bit = 1, at = 0;
    while (bit * 2 < this.tree.length) bit *= 2;
    for (; bit >= 1; bit >>= 1) {
      const k = at + bit;
      if (k < this.tree.length && this.tree[k] <= offset) {
        at = k;
        offset -= this.tree[k];
      }
    }
    return Math.max(0, Math.min(this.values.length - 1, at));
  }
}
