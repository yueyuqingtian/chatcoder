import "./styles";
import "../native-inspector/appearanceBoot";
import { createApp } from "vue";
import App from "../app/App.vue";
import "./native.css";

const root=document.getElementById("root");
if(!root)throw Error("启动页缺少工作区");
const app=createApp(App);
app.mount(root);
document.documentElement.removeAttribute("data-initial-paint");
root.removeAttribute("aria-busy");
if(import.meta.hot)import.meta.hot.dispose(()=>app.unmount());
