import { unified } from "unified";
import remarkParse from "remark-parse";
import remarkGfm from "remark-gfm";
import remarkRehype from "remark-rehype";
import { articleCache,project,type Article,type Spec } from "../../../frontend/src/core/article";
import { advanceSplit,prepareSplitTail } from "../components/chat/streamMarkdown";
import { livePrefix } from "../../../frontend/src/core/livePrefix";
const parser=unified().use(remarkParse).use(remarkGfm).use(remarkRehype).freeze();
export const parseSource=(source:string)=>parser.parse(source);
const cache=articleCache(text=>{
  try{return project(parser.runSync(parser.parse(text)) as Spec);}
  catch{return null;}
});

export const articlePlan=(text:string,store:boolean)=>cache(text,store);
export function prefixPlans(blocks:string[]){
  if(blocks.length>20)return null;
  const plans:Article[]=[];
  for(const block of blocks){
    const result=cache(block);
    if(!result)return null;
    plans.push(result.article);
  }
  return plans;
}

/** 只连接既有的 GFM 白名单与增量扫描器。活动正文计划由当前会话持有，不挤占历史缓存。 */
export function makeProjector(){
  return livePrefix(advanceSplit,prepareSplitTail,text=>articlePlan(text,false)?.article);
}
