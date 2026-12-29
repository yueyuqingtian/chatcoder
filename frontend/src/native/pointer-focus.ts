import "./pointer-focus.css";

// Text inputs can match :focus-visible after a click. Keep text editing (including
// caret movement and IME) in pointer mode until the user navigates by keyboard.
const textInputTypes = new Set(["text", "search", "url", "tel", "email", "password", "number"]);
const directionalKeys = new Set(["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Home", "End", "PageUp", "PageDown"]);
function isTextEditing(target: EventTarget | null): boolean {
  if (target instanceof HTMLInputElement) return textInputTypes.has(target.type);
  return target instanceof HTMLElement && (target instanceof HTMLTextAreaElement || target.isContentEditable);
}

if (typeof document !== "undefined") {
  const root = document.documentElement;
  const pointer = () => root.setAttribute("data-pointer-focus", "");
  const keyboard = (event: KeyboardEvent) => {
    if (event.isComposing || event.altKey || event.ctrlKey || event.metaKey) return;
    if (event.key === "Tab" || event.key === "F6"
      || (directionalKeys.has(event.key) && !isTextEditing(event.target))) {
      root.removeAttribute("data-pointer-focus");
    }
  };

  document.addEventListener("pointerdown", pointer, true);
  document.addEventListener("keydown", keyboard, true);
  import.meta.hot?.dispose(() => {
    document.removeEventListener("pointerdown", pointer, true);
    document.removeEventListener("keydown", keyboard, true);
    root.removeAttribute("data-pointer-focus");
  });
}
