/** 模型页只接收可展示字段。不传原始服务器记录、账号、连接地址、代理地址或凭据。 */
export interface Supplier {
  id: number;
  name: string;
  active: boolean;
  formatLabel: string;
  oauth: boolean;
  commandCode: boolean;
  status: "on" | "off" | "warn";
  badge: string;
}
export interface Item {
  id: number;
  name: string;
  active: boolean;
  multimodal: boolean;
  context: number | null;
  efforts: string[];
  max?: number | null;
  rate?: number | null;
  unavailable?: boolean;
}
export interface Fields {
  name: string;
  context_window: number;
  reasoning_efforts: string[];
  is_active: boolean;
  is_multimodal: boolean;
}
export type Batch = Partial<Omit<Fields,"name">> & { model_ids: number[] };
export type Scanned = Omit<Fields,"context_window"|"reasoning_efforts"> & { context_window?:number };
export type Located = Scanned & { existing:boolean };

export interface Catalog {
  suppliers: Supplier[];
  selected: Supplier | null;
  independent: Pick<Item, "id" | "name" | "active">[];
  items: Item[];
  list: "loading" | "ready" | "error";
  loading: boolean;
  failed: boolean;
}
export interface Actions {
  connection(el: HTMLElement | null): void;
  refresh(): Promise<void>;
  createSupplier(): void;
  choose(id:number): void;
  order(ids:number[]): Promise<boolean>;
  rename(name:string): void;
  enableSupplier(value:boolean): void;
  removeSupplier(): void;
  toggle(id:number,value:boolean): Promise<boolean>;
  remove(ids:number[],batch:boolean): void;
  efforts: string[];
  presets: ReadonlyArray<{label:string;value:number}>;
  pendingCreation: boolean;
  verifyCreation(): Promise<boolean>;
  edit(id:number | null,fields:Fields): Promise<boolean>;
  apply(batch:Batch): Promise<boolean>;
  scan(): Promise<Located[]>;
  saveScan(items:Scanned[],invalid:number): Promise<boolean>;
}

export function contextValue(value:string) {
  const n=Number(value.trim());
  return Number.isSafeInteger(n) && n>0 ? n : undefined;
}

/** 筛选/分页只改变可见集合；全选命中所有筛选结果，而非当前页。 */
export function pickRange(rows: Item[], before: Set<number>, start: number | null, end:number, range:boolean) {
  const next=new Set(before);
  const target=rows[end];
  if(!target)return next;
  const first=range && start!==null && rows[start] ? start : end;
  const select=!before.has(target.id);
  for(let i=Math.min(first,end);i<=Math.max(first,end);i++){
    if(select)next.add(rows[i].id);
    else next.delete(rows[i].id);
  }
  return next;
}
export const pageSize=24;
export function tags(item:Item) {
  return [
    item.context && item.context+" tokens",item.max && "max "+item.max,
    item.rate && "消耗 ×"+item.rate,item.unavailable && "不可用", item.multimodal && "多模态",
    item.efforts.length && "思考 "+item.efforts.join(" / "),
  ].filter((label):label is string=>typeof label==="string");
}
