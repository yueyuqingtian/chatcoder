/** 第一层只处理可信的文本树白名单；未知属性／标签原样交完整兼容解析器。
 * 不引入公式、语法高亮和可交互资源解析器。 */
import {memo,type ReactNode} from "react";
import {isSampling,recordMarkdown} from "../../perf/metrics";
import {articlePlan,ArticlePort} from "../../plugins/ArticlePort";

type Props={source:string;cache?:boolean;fallback:ReactNode};
const ArticleCandidate=memo(function ArticleCandidate({source,cache=true,fallback}:Props){
  const begin=isSampling()?performance.now():0;
  const native=articlePlan(source,cache);
  if(!native)return fallback;
  recordMarkdown(native.hit,begin?performance.now()-begin:0,native.count,native.nodes,native.chars);
  return <ArticlePort tail={native.article}/>;
});
export default ArticleCandidate;
