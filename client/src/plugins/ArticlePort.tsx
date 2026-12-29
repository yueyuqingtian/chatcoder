/** 随静态白名单或流式富文本入口加载。静态标记只运行一次 unified，不经 React VDOM 转写。
 * 需资源链接、媒体、交互表格、代码围栏或公式时由原 React 专用渲染器完整接管。 */
import { memo,useSyncExternalStore } from "react";
import { h } from "vue";
import { NativeArticle,articleViews as entries } from "../../../frontend/src/plugins/nativeArticle";
import type { Article } from "../../../frontend/src/core/article";
import { NaiveHost } from "../components/ui/NaiveHost";
export { articlePlan,prefixPlans } from "./articlePlans";

type Props={tail?:Article;sealed?:Article[];length?:number};
export const ArticlePort=memo(function ArticlePort({sealed,tail,length}:Props){
  useSyncExternalStore(entries.subscribe,entries.version);
  const View=entries.get("article")??NativeArticle;
  const live=length!==undefined;
  return <NaiveHost coalesceMount={!live} className={live?"md-body md-body-stream":"md-body"}
    data-rendered-length={length} data-text-renderer="vue-rich" node={h(View,{sealed,tail})}/>;
});
