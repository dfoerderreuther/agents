export function handleTerminalKey(event: KeyboardEvent, send: (data: string) => void, multiline: boolean): boolean {
  if (!multiline || event.key !== "Enter" || !event.shiftKey || event.ctrlKey || event.altKey || event.metaKey || event.isComposing) {
    return true;
  }
  event.preventDefault();
  if (event.type === "keydown") {
    // Both CLIs accept Ctrl+J for a newline without submitting.
    send("\n");
  }
  return false;
}
