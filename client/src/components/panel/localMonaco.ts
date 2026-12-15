/** plan-20261213-panel-detail：只在首次打开文件/差异时加载本地只读编辑器，不请求 CDN。 */
import { loader } from "@monaco-editor/react";
import * as monaco from "monaco-editor/editor/editor.api";
import EditorWorker from "monaco-editor/editor/editor.worker.js?worker";
import "monaco-editor/basic-languages/monaco.contribution.js";
import "monaco-editor/editor/contrib/clipboard/browser/clipboard.js";
import "monaco-editor/editor/contrib/find/browser/findController.js";
import "monaco-editor/editor/contrib/folding/browser/folding.js";
import "monaco-editor/editor/contrib/tokenization/browser/tokenization.js";
import "monaco-editor/editor/contrib/contextmenu/browser/contextmenu.js";
import "monaco-editor/editor/contrib/hover/browser/hoverContribution.js";
import "monaco-editor/editor/browser/coreCommands.js";

globalThis.MonacoEnvironment = { getWorker: () => new EditorWorker() };
loader.config({ monaco });
