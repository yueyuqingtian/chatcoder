/** 纯显示标记。输入由受信任的 GFM 解析器生成，但只接受静态标签白名单。
 * 不传播属性、样式、数据、URL 或原始 HTML。未知节点保留原有专用组件处理。 */
export type Spec={type:string;value?:string;tagName?:string;properties?:Record<string,unknown>;children?:Spec[]};
type Tag="p"|"h1"|"h2"|"h3"|"h4"|"h5"|"h6"|"ul"|"ol"|"li"|"strong"|"code"|"em"|"del"|"br"|"hr";
export type Mark=string|{tag:Tag;children:Mark[]};
export type Article={blocks:Mark[];nodes:number};
export const styles:Readonly<Record<Tag,string|undefined>>={
  p:"md-p",h1:"md-h1",h2:"md-h2",h3:"md-h3",h4:"md-h4",h5:"md-h5",h6:"md-h6",
  ul:"md-ul",ol:"md-ol",li:"md-li",strong:"md-strong",code:"md-inline-code",
  em:undefined,del:undefined,br:undefined,hr:undefined,
};

/** 先排除通常需要交互、解析本地路径、公式及安全处理的内容。真正边界是下方树检查。 */
const interactive=/[<\\$|\[@]|^\s{0,3}(>|~{3}|`{3})|https?:|www\./im;
export function candidate(source:string){
  return !!source&&source.length<=12000&&!interactive.test(source);
}

/** 大回答仅在有分段机会时允许增量扫描。每段仍走原 12k 独立白名单，不能放大单次解析上限。 */
export function liveCandidate(source:string){
  if(source.length<=12000)return candidate(source);
  return source.length<=96000&&source.includes("\n\n")&&!interactive.test(source);
}
export function project(root:Spec):Article|null{
  if(root.type!=="root"||!Array.isArray(root.children))return null;
  let nodes=0;
  function visit(children:Spec[],depth:number):Mark[]|null{
    if(depth>24)return null;
    const output:Mark[]=[];
    for(const node of children){
      if(++nodes>2000)return null;
      if(node.type==="text"&&typeof node.value==="string"){output.push(node.value);continue;}
      const tag=node.tagName;
      if(node.type!=="element"||typeof tag!=="string"||!Object.hasOwn(styles,tag)||
          !Array.isArray(node.children)||Object.keys(node.properties??{}).length)return null;
      const body=visit(node.children,depth+1);
      if(body===null)return null;
      output.push({tag:tag as Tag,children:body});
    }
    return output;
  }
  const blocks=visit(root.children,1);
  return blocks?.length?{blocks,nodes}:null;
}

/** 仅缓存不可变的显示计划，不保存 DOM、实例、交互回调或原始解析树。流式尾块不入缓存。 */
export function articleCache(parse:(text:string)=>Article|null,maxEntries=32,maxChars=131072,maxNodes=8000){
  const entries=new Map<string,Article>();
  let chars=0,nodes=0;
  return (text:string,cache=true)=>{
    if(!candidate(text))return null;
    const hit=cache&&entries.get(text);
    if(hit){
      entries.delete(text);
      entries.set(text,hit);
      return {article:hit,hit:true,count:entries.size,nodes,chars};
    }
    const article=parse(text);
    if(!article)return null;
    if(cache&&article.nodes<=maxNodes&&text.length<=maxChars&&maxEntries>0){
      entries.set(text,article);
      chars+=text.length;nodes+=article.nodes;
      while(entries.size>maxEntries||chars>maxChars||nodes>maxNodes){
        const key=entries.keys().next().value!;
        nodes-=entries.get(key)!.nodes;chars-=key.length;
        entries.delete(key);
      }
    }
    return {article,hit:false,count:entries.size,nodes,chars};
  };
}
