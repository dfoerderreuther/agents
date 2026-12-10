import type { Viewport } from "@xyflow/react";

type ViewportStorage = Pick<Storage, "getItem" | "setItem">;

export function readBoardViewport(scope: string, storage?: ViewportStorage): Viewport | undefined {
  try {
    const raw = (storage ?? localStorage).getItem(`agents.board.viewport.${scope}`);
    if (!raw) return;
    const value: unknown = JSON.parse(raw);
    if (!value || typeof value !== "object") return;
    const { x, y, zoom } = value as Viewport;
    if (Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(zoom) && zoom >= 0.25 && zoom <= 1.6) {
      return { x, y, zoom };
    }
  } catch {
    return;
  }
}

export function saveBoardViewport(scope: string, viewport: Viewport, storage?: ViewportStorage): void {
  try {
    (storage ?? localStorage).setItem(`agents.board.viewport.${scope}`, JSON.stringify(viewport));
  } catch {
    // Board navigation remains available when browser storage is blocked or full.
  }
}
