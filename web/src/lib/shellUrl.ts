interface ShellNode {
  kind: string;
  open_url?: string;
}

interface BrowserTab {
  opener: unknown;
  closed: boolean;
  location: Pick<Location, "replace">;
  close: () => void;
}

export function shellUrl(node: ShellNode): string | undefined {
  if (node.kind !== "shell" || !node.open_url?.trim()) return;
  try {
    const url = new URL(node.open_url.trim());
    if (url.protocol === "http:" || url.protocol === "https:") return url.href;
  } catch {
    return;
  }
}

export async function startWithShellUrl(
  node: ShellNode,
  start: () => Promise<unknown>,
  openTab: () => BrowserTab | null = () => window.open("about:blank", "_blank"),
): Promise<string | undefined> {
  const url = shellUrl(node);
  // Reserve the tab during the click, before awaiting the start request.
  const tab = url ? openTab() : null;
  if (tab) tab.opener = null;
  try {
    await start();
    if (tab && !tab.closed) tab.location.replace(url!);
    return url && !tab ? url : undefined;
  } catch (error) {
    tab?.close();
    throw error;
  }
}
