export function shortPath(path: string, root?: string): string {
  if (root && path.startsWith(root)) {
    const rest = path.slice(root.length);
    return "~" + (rest || "");
  }
  return path;
}

export function relTime(ts: number | null | undefined): string {
  if (!ts) return "—";
  const diff = ts * 1000 - Date.now();
  const abs = Math.abs(diff);
  const fmt = new Intl.RelativeTimeFormat(undefined, { numeric: "auto", style: "short" });
  if (abs < 60_000) return fmt.format(Math.round(diff / 1000), "second");
  if (abs < 3_600_000) return fmt.format(Math.round(diff / 60_000), "minute");
  if (abs < 86_400_000) return fmt.format(Math.round(diff / 3_600_000), "hour");
  return fmt.format(Math.round(diff / 86_400_000), "day");
}

export function clockTime(ts: number | null | undefined): string {
  if (!ts) return "";
  const d = new Date(ts * 1000);
  const sameDay = d.toDateString() === new Date().toDateString();
  return d.toLocaleString(undefined, sameDay
    ? { hour: "2-digit", minute: "2-digit" }
    : { weekday: "short", hour: "2-digit", minute: "2-digit" });
}

export function uptime(ts: number | null | undefined): string {
  if (!ts) return "";
  let s = Math.max(0, Math.floor(Date.now() / 1000 - ts));
  const h = Math.floor(s / 3600);
  s -= h * 3600;
  const m = Math.floor(s / 60);
  return h ? `${h}h ${m}m` : m ? `${m}m` : `${s}s`;
}

export const SWATCHES = [
  "#d4ff5c", "#5cf2a5", "#4dd8ff", "#7c9cff", "#b18cff",
  "#ff7ad9", "#ff6b6b", "#ffb84d", "#f5e663", "#c3c8d3",
];

export function slugify(s: string): string {
  return s.toLowerCase().trim().replace(/[^a-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60);
}

const TRANSLIT: Record<string, string> = { ä: "ae", ö: "oe", ü: "ue", Ä: "Ae", Ö: "Oe", Ü: "Ue", ß: "ss" };

/** Folder name of a node in .agentsproject, same rule as the backend: "My Ägent" -> "my-aegent". */
export function nodeSlug(name: string): string {
  const s = [...name].map((c) => TRANSLIT[c] ?? c).join("")
    .normalize("NFKD").replace(/[^\x00-\x7f]/g, "")
    .toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  return s.slice(0, 60).replace(/-+$/, "") || "node";
}

/** Path relative to base: "" for base itself, null when outside. */
export function relativeTo(path: string, base: string): string | null {
  if (path === base) return "";
  return path.startsWith(base + "/") ? path.slice(base.length + 1) : null;
}

export function baseName(path: string): string {
  return path.split("/").filter(Boolean).pop() ?? path;
}
