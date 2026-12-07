import { useEffect, useMemo, useState } from "react";
import { Empty, Flex, Select, Tooltip, Typography } from "antd";
import { HistoryOutlined } from "@ant-design/icons";
import { api, type Agent, type HistoryEntry, type Trigger } from "../lib/api";
import { C } from "../theme";
import { WHEN_ICON } from "./Board";

type Row = HistoryEntry & { node_id: string };

function when(ts: number): string {
  const d = new Date(ts * 1000);
  const time = d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
  if (d.toDateString() === new Date().toDateString()) return time;
  return `${d.toLocaleDateString([], { year: "numeric", month: "2-digit", day: "2-digit" })} ${time}`;
}

export function fmtDuration(s: number): string {
  if (s < 1) return "<1s";
  if (s < 60) return `${Math.round(s)}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m ${Math.round(s % 60)}s`;
  return `${Math.floor(s / 3600)}h ${Math.round((s % 3600) / 60)}m`;
}

function endColor(end: string | null): string {
  if (end == null) return C.busy;
  if (/^(finished|exit 0|sent|started)\b/.test(end)) return C.idle;
  if (/^(skipped|already running|stopped|cancelled|no end)/.test(end)) return C.muted;
  return "#ff6b6b"; // failed, non-zero exit
}

interface Props {
  projectId: string;
  agents: Agent[];
  triggers: Trigger[];
  /** Only this node's runs (node detail view): no node column, no filter. */
  nodeId?: string;
}

/** One line per run of every node in the project: date, node, what started it, run time, end event. */
export default function ProjectHistory({ projectId, agents, triggers, nodeId }: Props) {
  const [rows, setRows] = useState<Row[] | null>(null);
  const [nodeFilter, setNodeFilter] = useState<string | null>(null);
  const [now, setNow] = useState(Date.now() / 1000);

  useEffect(() => {
    let alive = true;
    setRows(null);
    const load = () =>
      (nodeId
        ? api.nodeHistory(nodeId, 500).then((r) => r.entries.map((e) => ({ ...e, node_id: nodeId })))
        : api.projectHistory(projectId, 500).then((r) => r.entries)
      ).then((e) => alive && setRows(e)).catch(() => {});
    load();
    const t = setInterval(() => {
      load();
      setNow(Date.now() / 1000);
    }, 3000);
    return () => {
      alive = false;
      clearInterval(t);
    };
  }, [projectId, nodeId]);

  const nodes = useMemo(() => {
    const m = new Map<string, { name: string; color: string; trigger?: Trigger }>();
    for (const a of agents) m.set(a.id, { name: a.name, color: a.color });
    for (const t of triggers) m.set(t.id, { name: t.name, color: t.color || "#ffb84d", trigger: t });
    return m;
  }, [agents, triggers]);

  const shown = rows?.filter((r) => !nodeFilter || r.node_id === nodeFilter) ?? null;

  return (
    <div className={nodeId ? "history-tab history-node" : "history-tab"}>
      <Flex align="center" gap={10} className="history-head">
        {!nodeId && <Select
          allowClear
          showSearch
          optionFilterProp="label"
          placeholder="All nodes"
          style={{ width: 260 }}
          value={nodeFilter ?? undefined}
          onChange={(v) => setNodeFilter(v ?? null)}
          options={[...nodes.entries()].map(([id, n]) => ({ value: id, label: n.name }))}
        />}
        <Typography.Text type="secondary" style={{ fontSize: 12 }}>
          {shown ? `${shown.length} run${shown.length === 1 ? "" : "s"}` : "…"} · stored in <code>.agentsproject/{nodeId ? ([...agents, ...triggers].find((n) => n.id === nodeId)?.slug ?? "…") : "<node>"}/runtime/history.log</code>
        </Typography.Text>
      </Flex>
      {shown && shown.length === 0 ? (
        <Empty
          style={{ padding: "60px 0" }}
          image={<HistoryOutlined style={{ fontSize: 40, color: "#3a4254" }} />}
          description="No runs yet"
        />
      ) : (
        <div className="history-table">
          <div className="history-row history-row-head">
            <span>Date</span>
            {!nodeId && <span>Node</span>}
            <span>Started by</span>
            <span style={{ textAlign: "right" }}>Run time</span>
            <span>End</span>
          </div>
          {shown?.map((r, i) => {
            const n = nodes.get(r.node_id);
            const Icon = n?.trigger ? WHEN_ICON[n.trigger.when] : null;
            return (
              <div key={`${r.node_id}-${r.at}-${i}`} className="history-row">
                <Tooltip title={new Date(r.at * 1000).toLocaleString()}><span className="h-at">{when(r.at)}</span></Tooltip>
                {!nodeId && <span className="h-node" title={n?.name}>
                  {Icon ? <Icon style={{ color: n!.color }} /> : <span className="swatch" style={{ background: n?.color ?? C.faint, width: 8, height: 8 }} />}
                  {n?.name ?? "(deleted node)"}
                </span>}
                <span className="h-src" title={r.source}>{r.source}</span>
                <span className="h-dur">{n?.trigger ? "–" : r.end == null ? fmtDuration(now - r.at) : r.duration == null ? "–" : fmtDuration(r.duration)}</span>
                <span className="h-end" title={r.end ?? "running"} style={{ color: endColor(r.end) }}>{r.end ?? "running…"}</span>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
