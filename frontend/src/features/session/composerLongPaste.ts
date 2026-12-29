/** Normal paste stays unchanged. Only a later explicit action may attach this text. */
const LEGACY_TEXT_CHARS = 10_000;
const LEGACY_TEXT_LINES = 200;
// Match the existing candidate text attachment staging limit in native/textFiles.ts.
const MAX_ATTACHMENT_BYTES = 64 * 1024;
type TextClipboard = Pick<DataTransfer, "items" | "files" | "types" | "getData">;

function eligible(text: string): boolean {
  if (!text || text.length > MAX_ATTACHMENT_BYTES) return false;
  let bytes = 0, lines = 1;
  for (let i = 0; i < text.length; ++i) {
    const ch = text.charCodeAt(i);
    if (ch >= 0xd800 && ch <= 0xdbff) {
      const low = text.charCodeAt(i + 1);
      if (!(low >= 0xdc00 && low <= 0xdfff)) return false;
      bytes += 4;
      ++i;
    } else if (ch >= 0xdc00 && ch <= 0xdfff) return false;
    else {
      bytes += ch < 0x80 ? 1 : ch < 0x800 ? 2 : 3;
      if (ch === 13 || (ch === 10 && text.charCodeAt(i - 1) !== 13)) ++lines;
    }
    if (bytes > MAX_ATTACHMENT_BYTES) return false;
  }
  return text.length >= LEGACY_TEXT_CHARS || lines >= LEGACY_TEXT_LINES;
}

/** Ignore mixed, unknown and rich paste rather than replacing browser behavior. */
export function longPlainClipboard(clipboard: TextClipboard): string | undefined {
  try {
    const types = Array.from(clipboard.types);
    if (types.length !== 1 || types[0].toLowerCase() !== "text/plain" ||
        clipboard.files.length !== 0 || Array.from(clipboard.items).some(item =>
          item.kind !== "string" || item.type.toLowerCase() !== "text/plain")) return undefined;
    const text = clipboard.getData("text/plain");
    return eligible(text) ? text : undefined;
  } catch {
    return undefined;
  }
}

export type LongPasteDraft = Readonly<{ before: string; pasted: string; original: string }>;
export function planLongPaste(before: string, start: number, end: number, original: string): LongPasteDraft | undefined {
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) ||
      start < 0 || end < start || end > before.length || !eligible(original)) return undefined;
  // The textarea normalizes line endings; the attachment retains the original.
  const pasted = before.slice(0, start) + original.replace(/\r\n?/g, "\n") + before.slice(end);
  return pasted !== before ? { before, pasted, original } : undefined;
}

/** Call only for the same original field after matching local staging and uninterrupted draft ownership. */
export function restoreBeforeLongPaste(plan: LongPasteDraft, current: string): string | undefined {
  return current === plan.pasted ? plan.before : undefined;
}

export function createLongPasteAttachment(plan: LongPasteDraft, nonce: string): File | undefined {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(nonce) ||
      !eligible(plan.original)) return undefined;
  return new File([plan.original], "pasted-text-" + nonce + ".txt", { type: "text/plain;charset=utf-8" });
}

const GENERATED_NAME = /^pasted-text-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.txt$/;
export function isLongPasteAttachment(file: Pick<File, "name" | "size" | "type">): boolean {
  return GENERATED_NAME.test(file.name) && Number.isSafeInteger(file.size) &&
    file.size > 0 && file.size <= MAX_ATTACHMENT_BYTES && file.type === "text/plain;charset=utf-8";
}
