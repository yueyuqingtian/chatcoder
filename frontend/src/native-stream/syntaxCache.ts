/** 只缓存已归档消息的语法树，不缓存 VNode、选择状态、用户操作回调或解析失败。
 * 弱键不会使已切走的会话继续存活；不把流式增量加入缓存，正文变更必重新解析。
 */
type Branch<T> = {children?:T[]};
type Bound = Readonly<{records:number;nodes:number;characters:number;single:number}>;
const limits:Bound={records:56,nodes:20_000,characters:256_000,single:48_000};

export function syntaxCache<T extends Branch<T>>(parse:(source:string)=>T,budget:Bound=limits){
  let entries=new WeakMap<object,{text:string;tree:T}>();
  let count=0,used=0,characters=0;
  function within(root:T){
    let n=1;
    const queue=[root];
    while(queue.length){
      const children=queue.pop()!.children;
      if(!children?.length)continue;
      n+=children.length;
      if(n>budget.nodes)return n;
      for(const child of children)queue.push(child);
    }
    return n;
  }
  return (text:string,owner?:object)=>{
    if(!owner||text.length>budget.single||text.length>budget.characters)return parse(text);
    const previous=entries.get(owner);
    if(previous?.text===text)return previous.tree;
    const tree=parse(text);
    const size=within(tree);
    if(size>budget.nodes)return tree;
    // 不为 LRU 序列保留一份强引用。计数只加不减、偏保守；超额时整批换代。
    if(count>=budget.records||used+size>budget.nodes||characters+text.length>budget.characters){
      entries=new WeakMap();
      count=used=characters=0;
    }
    entries.set(owner,{text,tree});
    count++;used+=size;characters+=text.length;
    return tree;
  };
}
