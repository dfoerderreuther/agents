import type { Status } from "../lib/api";
import { C } from "../theme";

const META: Record<Status, { label: string; color: string; pulse?: boolean }> = {
  busy: { label: "working", color: C.busy, pulse: true },
  idle: { label: "idle", color: C.idle },
  stopped: { label: "stopped", color: C.faint },
  exited: { label: "exited", color: C.dead },
};

export default function StatusBadge({ status, exitCode }: { status: Status; exitCode?: number | null }) {
  const m = META[status];
  return (
    <span className="status-pill" style={{ color: m.color, borderColor: `color-mix(in srgb, ${m.color} 35%, transparent)` }}>
      <span className={`status-dot ${m.pulse ? "pulse" : ""}`} style={{ background: m.color, color: m.color }} />
      {m.label}
      {status === "exited" && exitCode != null && <span style={{ opacity: 0.7 }}>({exitCode})</span>}
    </span>
  );
}
