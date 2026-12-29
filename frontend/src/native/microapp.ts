import "./pointer-focus";
import {createApp} from "vue";
import MicroAppWindow from "../features/windows/MicroAppWindow.vue";
import "../../../client/src/microapp/microapp-window.css";

const app=createApp(MicroAppWindow);
app.mount("#microapp-root");
if(import.meta.hot)import.meta.hot.dispose(()=>app.unmount());
