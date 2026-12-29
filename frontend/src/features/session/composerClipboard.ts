/** Only an explicit, file-only Paste may use the same upload route as the file picker. */
const MAX_FILE_BYTES = 10 * 1024 * 1024; // server-rs/src/transfers.rs multipart ceiling

export function composerClipboardFiles(data: Pick<DataTransfer, "items" | "files" | "types">): File[] {
  const items = Array.from(data.items);
  if (items.some(item => item.kind !== "file") ||
      Array.from(data.types).some(type => type.toLowerCase() !== "files")) return [];
  const direct = items.map(item => item.getAsFile()).filter((file): file is File => file !== null);
  const files = direct.length ? direct : Array.from(data.files); // Windows clipboard fallback
  return files.every(file => file.size > 0 && file.size <= MAX_FILE_BYTES) ? files : [];
}
