import {installGroup} from "../core/plugins";
import NativeArticle from "./NativeArticleView.vue";
export {NativeArticle};
export const articleViews=installGroup("workbench.markup",{article:NativeArticle});
if(import.meta.hot)import.meta.hot.dispose(articleViews.dispose);
