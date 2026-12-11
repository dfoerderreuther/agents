import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Background,
  BackgroundVariant,
  BaseEdge,
  ControlButton,
  Controls,
  Handle,
  MarkerType,
  MiniMap,
  NodeResizer,
  Panel,
  Position,
  ReactFlow,
  ReactFlowProvider,
  getBezierPath,
  useNodesInitialized,
  useNodesState,
  useReactFlow,
  type Connection,
  type Edge,
  type EdgeProps,
  type Node,
  type NodeProps,
} from "@xyflow/react";
import "@xyflow/react/dist/style.css";
import { App, Button, Flex, Form, Input, Modal, Popconfirm, Progress, Tooltip } from "antd";
import {
  ApartmentOutlined,
  CompassOutlined,
  NumberOutlined,
  ClockCircleFilled,
  DeleteOutlined,
  EyeFilled,
  InboxOutlined,
  LinkOutlined,
  MinusSquareOutlined,
  PlusSquareOutlined,
  SettingOutlined,
  WarningFilled,
  ThunderboltFilled,
} from "@ant-design/icons";
import { api, type Agent, type BoardGroup, type Project, type Trigger } from "../lib/api";
import { SWATCHES, clockTime, relTime, relativeTo, shortPath } from "../lib/format";
import { readBoardViewport, saveBoardViewport } from "../lib/boardViewport";
import { shellUrl } from "../lib/shellUrl";
import { C } from "../theme";
import StatusBadge from "./StatusBadge";
import { TO_INBOX_COLOR } from "./ToInboxDialog";
import { meterColor } from "./UsageWidget";
import NodeIcon from "./NodeIcon";

type AgentNodeData = { agent: Agent; project?: Project; fsRoot: string; showProject: boolean; scheduled: number | null };
type AgentNode = Node<AgentNodeData, "agent">;
type TriggerNodeData = { trigger: Trigger; firing: boolean };
type TriggerNode = Node<TriggerNodeData, "trigger">;
type BoxNodeData = {
  group: BoardGroup;
  dropTarget: boolean;
  members: { agents: number; triggers: number; busy: number; colors: string[] };
  onToggle: (g: BoardGroup) => void;
  onEdit: (g: BoardGroup) => void;
  onResized: (id: string, r: { x: number; y: number; width: number; height: number }) => void;
};
type BoxNode = Node<BoxNodeData, "box">;
type BoardNode = AgentNode | TriggerNode | BoxNode;
type LinkEdgeData = { trigger: Trigger; color: string; active: boolean };
type LinkEdge = Edge<LinkEdgeData, "link">;

const NODE_W = 236;
const TRIGGER_W = 190;
const TRIGGER_COLOR = "#ffb84d";
const COLLAPSED_W = 240; // keep in step with backend/app/layout.py COLLAPSED
const COLLAPSED_H = 76;
const GRID = 20; // board grid: dots, and the step nodes and groups snap to while it is on
const COLLAPSED_DESC_H = 112; // a collapsed card with a description (two lines more)
const collapsedH = (g: BoardGroup) => (g.description ? COLLAPSED_DESC_H : COLLAPSED_H);

/** Which board scope is shown: every node, or one project. */
export type BoardScope = { kind: "all" } | { kind: "project"; id: string };

export const WHEN_ICON = {
  after: ThunderboltFilled,
  schedule: ClockCircleFilled,
  watch: EyeFilled,
  inbox: InboxOutlined,
} as const;

export function triggerSummary(t: Trigger): string {
  switch (t.when) {
    case "after":
      return t.pattern ? `after · ${t.pattern}` : "after finish";
    case "schedule":
      return t.cron || "no schedule";
    case "watch":
      return `watch · ${t.pattern}`;
    case "inbox":
      return t.pattern ? `inbox · ${t.pattern}` : "new inbox item";
  }
}

function AgentNodeView({ data, selected }: NodeProps<AgentNode>) {
  const { agent, project, fsRoot, showProject } = data;
  const status = agent.runtime.status;
  const running = status === "idle" || status === "busy";
  const rel = project ? relativeTo(agent.home_dir, project.folder) : null;
  const url = shellUrl(agent);
  const ctx = running ? agent.telemetry?.context_pct : null;
  const tag = agent.kind === "shell" ? (agent.run === "job" ? "job" : ">_") : agent.mode === "github_terminal" ? "copilot" : agent.mode === "github" ? "copilot -p" : agent.mode === "headless" ? "-p" : agent.mode === "openrouter" ? agent.output ?? "text" : null;
  return (
    <div
      className={`board-node ${status === "busy" ? "busy" : ""} ${agent.health ? "health-warn" : ""}`}
      style={{
        width: NODE_W,
        borderColor: selected ? agent.color : `color-mix(in srgb, ${agent.color} ${status === "busy" ? 55 : 22}%, ${C.border})`,
        ["--node-color" as string]: agent.color,
      }}
    >
      <Handle type="target" id="l" position={Position.Left} className="board-handle" />
      <Handle type="target" id="t" position={Position.Top} className="board-handle" />
      <div className="board-node-bar" style={{ background: agent.color }} />
      <div style={{ padding: "10px 12px 10px 14px" }}>
        <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
          <NodeIcon node={agent} />
          <span style={{ fontWeight: 600, fontSize: 14, flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
            {agent.name}
          </span>
          {url && (
            <Tooltip title={url}>
              <a href={url} target="_blank" rel="noopener noreferrer" className="nodrag nopan"
                aria-label={`Open ${agent.name} URL`} onClick={(event) => event.stopPropagation()}>
                <LinkOutlined />
              </a>
            </Tooltip>
          )}
          {agent.health && (
            <Tooltip title={<>Health check: {agent.health.message}</>}>
              <WarningFilled className="health-icon" />
            </Tooltip>
          )}
          {tag && (
            <Tooltip title={agent.kind === "shell" ? `${agent.run === "job" ? "Job" : "Service"}${agent.command ? ` · ${agent.command}` : ""}` : agent.mode === "github_terminal" ? "GitHub Copilot: live terminal session" : agent.mode === "github" ? "GitHub Copilot: one CLI run per prompt" : "Headless: runs claude -p per prompt"}>
              <span className="mono" style={{ fontSize: 10, color: C.muted, border: `1px solid ${C.border}`, borderRadius: 4, padding: "0 4px" }}>{tag}</span>
            </Tooltip>
          )}
        </div>
        <div style={{ display: "flex", alignItems: "center", gap: 8, marginTop: 6 }}>
          <StatusBadge status={status} exitCode={agent.runtime.exit_code} />
          {ctx != null && (
            <Tooltip title={`Context ${Math.round(ctx)}% used`}>
              <span style={{ flex: 1 }}>
                <Progress percent={Math.round(ctx)} showInfo={false} size={[60, 4]} strokeColor={meterColor(ctx)} />
              </span>
            </Tooltip>
          )}
        </div>
        <div className="mono" style={{ fontSize: 10.5, color: C.muted, marginTop: 7, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
          {showProject && project ? `${project.name} · ` : ""}
          {rel != null ? `./${rel}` : shortPath(agent.home_dir, fsRoot)}
        </div>
      </div>
      <Handle type="source" id="r" position={Position.Right} className="board-handle" />
      <Handle type="source" id="b" position={Position.Bottom} className="board-handle" />
    </div>
  );
}

/** "To inbox": an end node after a node; files its documents into the inbox as one item type. */
function ToInboxNodeView({ t, selected }: { t: Trigger; selected: boolean }) {
  const color = t.enabled ? TO_INBOX_COLOR : C.faint;
  const failed = t.last_fired && /^(failed|skipped|invalid)/.test(t.last_fired.result);
  const ti = t.to_inbox!;
  return (
    <div
      className={`trigger-node to-inbox-node ${t.enabled ? "" : "disabled"} ${t.health ? "health-warn" : ""}`}
      style={{ width: TRIGGER_W, borderColor: selected ? color : `color-mix(in srgb, ${color} 40%, ${C.border})`, ["--node-color" as string]: color }}
    >
      <Handle type="target" id="l" position={Position.Left} className="board-handle" />
      <Handle type="target" id="t" position={Position.Top} className="board-handle" />
      <Flex align="center" gap={8}>
        <span className="trigger-icon" style={{ color, background: `color-mix(in srgb, ${color} 14%, transparent)` }}><InboxOutlined /></span>
        <div style={{ minWidth: 0, flex: 1 }}>
          <div style={{ fontWeight: 600, fontSize: 12.5, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
            {t.health && (
              <Tooltip title={<>Health check: {t.health.message}</>}>
                <WarningFilled className="health-icon" style={{ marginRight: 5 }} />
              </Tooltip>
            )}
            To inbox
          </div>
          <div className="mono" style={{ fontSize: 10.5, color: C.muted, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
            {ti.type} · {t.pattern}
          </div>
        </div>
      </Flex>
      {t.last_fired && (
        <div style={{ fontSize: 10.5, color: failed ? C.busy : C.faint, marginTop: 5, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
          <Tooltip title={t.last_fired.result}>{failed ? "⚠ " : ""}filed {relTime(t.last_fired.at)}</Tooltip>
        </div>
      )}
    </div>
  );
}

function TriggerNodeView({ data, selected }: NodeProps<TriggerNode>) {
  const { trigger: t, firing } = data;
  if (t.to_inbox) return <ToInboxNodeView t={t} selected={!!selected} />;
  const Icon = WHEN_ICON[t.when];
  const color = t.enabled ? t.color || TRIGGER_COLOR : C.faint;
  const failed = t.last_fired && /^(failed|skipped|invalid)/.test(t.last_fired.result);
  return (
    <div
      className={`trigger-node ${firing ? "firing" : ""} ${t.enabled ? "" : "disabled"} ${t.health ? "health-warn" : ""}`}
      style={{ width: TRIGGER_W, borderColor: selected ? color : `color-mix(in srgb, ${color} 40%, ${C.border})`, ["--node-color" as string]: color }}
    >
      {t.when === "after" && (<>
        <Handle type="target" id="l" position={Position.Left} className="board-handle" />
        <Handle type="target" id="t" position={Position.Top} className="board-handle" />
      </>)}
      <Flex align="center" gap={8}>
        <span className="trigger-icon" style={{ color, background: `color-mix(in srgb, ${color} 14%, transparent)` }}><Icon /></span>
        <div style={{ minWidth: 0, flex: 1 }}>
          <div style={{ fontWeight: 600, fontSize: 12.5, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
            {t.health && (
              <Tooltip title={<>Health check: {t.health.message}</>}>
                <WarningFilled className="health-icon" style={{ marginRight: 5 }} />
              </Tooltip>
            )}
            {t.name}
          </div>
          <div className="mono" style={{ fontSize: 10.5, color: C.muted, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
            {triggerSummary(t)}
          </div>
        </div>
      </Flex>
      {t.prompt.trim() && (
        <Tooltip title={<pre style={{ margin: 0, whiteSpace: "pre-wrap", fontSize: 12 }}>{t.prompt}</pre>}>
          <div className="mono trigger-node-prompt">→ {t.prompt.trim().split("\n")[0]}</div>
        </Tooltip>
      )}
      {(t.next_run || t.last_fired) && (
        <div style={{ fontSize: 10.5, color: failed ? C.busy : C.faint, marginTop: 5, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
          {t.when === "schedule" && t.next_run ? `next ${relTime(t.next_run)}` : null}
          {t.when === "schedule" && t.next_run && t.last_fired ? " · " : null}
          {t.last_fired ? <Tooltip title={t.last_fired.result}>{failed ? "⚠ " : ""}fired {relTime(t.last_fired.at)}</Tooltip> : null}
        </div>
      )}
      <Handle type="source" id="r" position={Position.Right} className="board-handle" />
      <Handle type="source" id="b" position={Position.Bottom} className="board-handle" />
    </div>
  );
}

/** Group frame: dashed outline, coloured label (the drag handle), no fill. */
function BoxNodeView({ id, data, selected }: NodeProps<BoxNode>) {
  const { group, dropTarget, members, onToggle, onEdit, onResized } = data;
  if (group.collapsed) {
    const parts = [`${members.agents} node${members.agents === 1 ? "" : "s"}`];
    if (members.triggers) parts.push(`${members.triggers} trigger${members.triggers === 1 ? "" : "s"}`);
    return (
      <div className={`box-card ${selected ? "selected" : ""}`} style={{ ["--box-color" as string]: group.color }} onDoubleClick={() => onToggle(group)}>
        <Handle type="target" id="l" position={Position.Left} className="board-handle" />
        <Handle type="target" id="t" position={Position.Top} className="board-handle" />
        <Flex align="center" gap={8}>
          <span className="box-card-swatch" />
          <span className="box-card-name">{group.name}</span>
          <Tooltip title="Expand group">
            <PlusSquareOutlined className="box-card-toggle nodrag" onClick={(e) => { e.stopPropagation(); onToggle(group); }} />
          </Tooltip>
        </Flex>
        {group.description && (
          <Tooltip title={<span style={{ whiteSpace: "pre-wrap" }}>{group.description}</span>} mouseEnterDelay={0.5}>
            <div className="box-card-desc">{group.description}</div>
          </Tooltip>
        )}
        <Flex align="center" gap={6} className="box-card-meta">
          <span className="box-card-dots">
            {members.colors.slice(0, 8).map((c, i) => <i key={i} style={{ background: c }} />)}
          </span>
          <span>{parts.join(" · ")}</span>
          {members.busy > 0 && <span style={{ color: C.busy }}>· {members.busy} working</span>}
        </Flex>
        <Handle type="source" id="r" position={Position.Right} className="board-handle" />
        <Handle type="source" id="b" position={Position.Bottom} className="board-handle" />
      </div>
    );
  }
  return (
    <>
      <NodeResizer
        isVisible={selected}
        minWidth={200}
        minHeight={120}
        color={group.color}
        handleClassName="box-resize-handle"
        lineClassName="box-resize-line"
        onResizeEnd={(_, p) => onResized(id, p)}
      />
      <div
        className={`box-frame ${dropTarget ? "drop" : ""}`}
        style={{ ["--box-color" as string]: group.color }}
      >
        {group.description && (
          <Tooltip title={<span style={{ whiteSpace: "pre-wrap" }}>{group.description}</span>} mouseEnterDelay={0.6} placement="topLeft">
            <div className="box-desc">{group.description}</div>
          </Tooltip>
        )}
        <div className="box-label" style={{ background: group.color }} onDoubleClick={() => onEdit(group)}>
          <span>{group.name}</span>
          <Tooltip title="Collapse group">
            <MinusSquareOutlined
              className="box-label-edit nodrag"
              onClick={(e) => {
                e.stopPropagation();
                onToggle(group);
              }}
            />
          </Tooltip>
          <SettingOutlined
            className="box-label-edit nodrag"
            onClick={(e) => {
              e.stopPropagation();
              onEdit(group);
            }}
          />
        </div>
      </div>
    </>
  );
}

function LinkEdgeView(props: EdgeProps<LinkEdge>) {
  const { id, sourceX, sourceY, targetX, targetY, sourcePosition, targetPosition, data, markerEnd, selected } = props;
  const [path] = getBezierPath({ sourceX, sourceY, sourcePosition, targetX, targetY, targetPosition });
  const t = data!.trigger;
  const color = t.enabled ? data!.color : C.faint;
  return (
    <BaseEdge
      id={id}
      path={path}
      markerEnd={markerEnd}
      interactionWidth={14}
      style={{ stroke: color, strokeWidth: selected ? 2.4 : 1.6, strokeDasharray: t.enabled ? undefined : "5 5", opacity: t.enabled ? 0.9 : 0.6 }}
      className={data!.active && t.enabled ? "edge-flow" : undefined}
    />
  );
}

const nodeTypes = { agent: AgentNodeView, trigger: TriggerNodeView, box: BoxNodeView };
const edgeTypes = { link: LinkEdgeView };

/** Layered default layout for nodes never placed by hand: sources left, targets right. */
function layeredLayout(ids: string[], links: [string, string][]) {
  const depth = new Map(ids.map((id) => [id, 0]));
  const known = new Set(ids);
  const edges = links.filter(([a, b]) => known.has(a) && known.has(b));
  for (let i = 0; i < ids.length; i++) {
    let changed = false;
    for (const [a, b] of edges) {
      const d = Math.min(depth.get(a)! + 1, ids.length);
      if (d > depth.get(b)!) {
        depth.set(b, d);
        changed = true;
      }
    }
    if (!changed) break; // cycles stop at the iteration cap
  }
  const rowInLayer = new Map<number, number>();
  const pos = new Map<string, { x: number; y: number }>();
  for (const id of ids) {
    const d = depth.get(id)!;
    const row = rowInLayer.get(d) ?? 0;
    rowInLayer.set(d, row + 1);
    pos.set(id, { x: 60 + d * 300, y: 60 + row * 170 });
  }
  return pos;
}

const round = (p: { x: number; y: number }) => ({ x: Math.round(p.x), y: Math.round(p.y) });

function GroupDialog({ group, onClose, onSaved, onDeleted }: {
  group: BoardGroup;
  onClose: () => void;
  onSaved: () => void;
  onDeleted: (g: BoardGroup) => void;
}) {
  const [name, setName] = useState(group.name);
  const [color, setColor] = useState(group.color);
  const [description, setDescription] = useState(group.description ?? "");
  const [saving, setSaving] = useState(false);
  async function save() {
    if (!name.trim()) return;
    setSaving(true);
    try {
      await api.updateGroup(group.id, { name: name.trim(), color, description: description.trim() });
      onSaved();
    } finally {
      setSaving(false);
    }
  }
  return (
    <Modal
      open
      width={420}
      title="Group"
      onCancel={onClose}
      destroyOnHidden
      footer={
        <Flex gap={8} align="center">
          <Popconfirm
            title="Remove this group?"
            description="Its nodes stay on the board."
            okText="Remove"
            okButtonProps={{ danger: true }}
            onConfirm={async () => {
              await api.removeGroup(group.id);
              onDeleted(group);
            }}
          >
            <Button type="text" danger icon={<DeleteOutlined />}>Remove</Button>
          </Popconfirm>
          <div style={{ flex: 1 }} />
          <Button onClick={onClose}>Cancel</Button>
          <Button type="primary" loading={saving} onClick={save}>Save</Button>
        </Flex>
      }
    >
      <Form layout="vertical" requiredMark={false} style={{ marginTop: 16 }} onFinish={save}>
        <Form.Item label="Name">
          <Input autoFocus maxLength={60} value={name} onChange={(e) => setName(e.target.value)} onPressEnter={save} />
        </Form.Item>
        <Form.Item label="Description" extra="Optional. Shown at the top of the group; shortened when it is collapsed.">
          <Input.TextArea
            maxLength={2000}
            autoSize={{ minRows: 2, maxRows: 8 }}
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            placeholder="What these nodes do together"
          />
        </Form.Item>
        <Form.Item label="Color" style={{ marginBottom: 0 }}>
          <Flex gap={8} wrap>
            {SWATCHES.map((c) => (
              <button
                key={c}
                type="button"
                className="swatch"
                aria-label={c}
                onClick={() => setColor(c)}
                style={{ background: c, width: 22, height: 22, outline: color === c ? `2px solid ${c}` : "none", outlineOffset: 2, border: "none", cursor: "pointer" }}
              />
            ))}
          </Flex>
        </Form.Item>
      </Form>
    </Modal>
  );
}

interface Props {
  agents: Agent[];
  triggers: Trigger[];
  groups: BoardGroup[];
  scope: BoardScope;
  projectById: Map<string, Project>;
  fsRoot: string;
  showProject: boolean;
  onOpen: (agent: Agent) => void;
  onOpenTrigger: (trigger: Trigger) => void;
  /** Dragged from one runnable node to another: offer an "after" trigger between them. */
  onConnect: (sourceId: string, targetId: string, at: { x: number; y: number }) => void;
  onChanged: () => void;
  /** A connection dragged from a node (or trigger) and dropped on empty board: offer new nodes there.
   *  at: board position for the new node; screen: where to show the menu. */
  onConnectToEmpty?: (fromId: string, fromKind: "node" | "trigger", at: { x: number; y: number }, screen: { x: number; y: number }) => void;
  /** Counts up when "New group" (next to New node) is clicked: add a group at a free spot. */
  groupRequest?: number;
  onGroupRequestDone?: () => void;
}

function BoardInner({ agents, triggers, groups, scope, projectById, fsRoot, showProject, onOpen, onOpenTrigger, onConnect, onConnectToEmpty, onChanged, groupRequest, onGroupRequestDone }: Props) {
  const rf = useReactFlow<BoardNode, LinkEdge>();
  const viewportScope = scope.kind === "project" ? `project:${scope.id}` : "all";
  const [initialViewport] = useState(() => readBoardViewport(viewportScope));
  const { message } = App.useApp();
  const wrapRef = useRef<HTMLDivElement>(null);
  const [nodes, setNodes, onNodesChange] = useNodesState<BoardNode>([]);
  const [dropTarget, setDropTarget] = useState<string | null>(null);
  const [miniMap, setMiniMap] = useState(() => localStorage.getItem("agents.minimap") !== "off");
  const [grid, setGrid] = useState(() => localStorage.getItem("agents.grid") !== "off");
  const gridRef = useRef(grid);
  gridRef.current = grid;
  const toggleGrid = () =>
    setGrid((on) => {
      localStorage.setItem("agents.grid", on ? "off" : "on");
      return !on;
    });
  const toggleMiniMap = () =>
    setMiniMap((on) => {
      localStorage.setItem("agents.minimap", on ? "off" : "on");
      return !on;
    });
  const [editingGroup, setEditingGroup] = useState<BoardGroup | null>(null);
  const [arranging, setArranging] = useState(false);
  async function autoLayout() {
    if (scope.kind !== "project") return;
    setArranging(true);
    try {
      // measured sizes make the spacing exact; the server has defaults for the rest
      const sizes: Record<string, [number, number]> = {};
      for (const n of rf.getNodes()) {
        if (n.type !== "box" && n.measured?.width && n.measured?.height) sizes[n.id] = [Math.round(n.measured.width), Math.round(n.measured.height)];
      }
      await api.autoLayout(scope.id, sizes);
      onChanged();
      setTimeout(() => rf.fitView({ padding: 0.2, maxZoom: 1.1, duration: 400 }), 400);
    } catch (e) {
      message.error((e as Error).message);
    } finally {
      setArranging(false);
    }
  }
  // Group membership changed locally but not yet confirmed by a refresh: node id -> group id | null.
  const pending = useRef(new Map<string, string | null>());
  // Last position seen from the server per node: a change there (board.yaml edited on disk,
  // another browser) moves the node; otherwise the local position wins.
  const serverPos = useRef(new Map<string, string>());

  const agentById = useMemo(() => new Map(agents.map((a) => [a.id, a])), [agents]);
  const visibleTriggers = useMemo(
    () => triggers.filter((t) => (scope.kind === "all" ? agents.some((a) => a.project_id === t.project_id) : t.project_id === scope.id)),
    [triggers, agents, scope],
  );

  const triggerById = useMemo(() => new Map(visibleTriggers.map((t) => [t.id, t])), [visibleTriggers]);
  const groupById = useMemo(() => new Map(groups.map((g) => [g.id, g])), [groups]);
  const visibleGroups = useMemo(
    () => groups.filter((g) => (scope.kind === "all" ? agents.some((a) => a.project_id === g.project_id) : g.project_id === scope.id)),
    [groups, scope, agents],
  );  const collapsedIds = useMemo(() => new Set(visibleGroups.filter((g) => g.collapsed).map((g) => g.id)), [visibleGroups]);
  const membersOf = useCallback(
    (gid: string) => {
      const as = agents.filter((a) => a.group_id === gid);
      return {
        agents: as.length,
        triggers: visibleTriggers.filter((t) => t.group_id === gid).length,
        busy: as.filter((a) => a.runtime.status === "busy").length,
        colors: as.map((a) => a.color),
      };
    },
    [agents, visibleTriggers],
  );
  const toggleGroup = useCallback(
    (g: BoardGroup) => {
      api.updateGroup(g.id, { collapsed: !g.collapsed }).then(onChanged).catch((e) => message.error((e as Error).message));
    },
    [onChanged, message],
  );
  // next scheduled run per agent (from schedule triggers targeting it)
  const scheduled = useMemo(() => {
    const m = new Map<string, number>();
    for (const t of visibleTriggers) {
      if (t.when !== "schedule" || !t.enabled || !t.next_run) continue;
      for (const id of t.target_ids) m.set(id, Math.min(m.get(id) ?? Infinity, t.next_run));
    }
    return m;
  }, [visibleTriggers]);

  const savePosition = useCallback((id: string, data: { board_x: number; board_y: number; group_id?: string | null }) => {
    const p = triggerById.has(id) ? api.updateTrigger(id, data) : api.update(id, data);
    return p.catch(() => {});
  }, [triggerById]);

  const onResized = useCallback(
    (id: string, r: { x: number; y: number; width: number; height: number }) => {
      // with the grid on, the frame's edges land on it (an older, off-grid size included)
      const snap = (v: number) => (gridRef.current ? Math.round(v / GRID) * GRID : Math.round(v));
      const g = { x: snap(r.x), y: snap(r.y), width: Math.max(snap(r.width), 200), height: Math.max(snap(r.height), 120) };
      if (gridRef.current) {
        setNodes((ns) => ns.map((n) => (n.id === id ? { ...n, position: { x: g.x, y: g.y }, width: g.width, height: g.height } : n)));
      }
      api.updateGroup(id, g).catch(() => {});
      // resizing from the top/left edge shifts the members' relative positions
      for (const n of rf.getNodes()) {
        if (n.parentId === id) savePosition(n.id, { board_x: Math.round(n.position.x), board_y: Math.round(n.position.y) });
      }
    },
    [rf, savePosition, setNodes],
  );

  const links = useMemo(() => {
    const out: [string, string][] = [];
    for (const t of visibleTriggers) {
      if (t.when === "after" && t.source_id) out.push([t.source_id, t.id]);
      for (const id of t.target_ids) out.push([t.id, id]);
    }
    return out;
  }, [visibleTriggers]);

  // Sync server data into nodes. Local positions win (a 2s refresh never snaps a box back),
  // unless the node's group membership changed elsewhere.
  useEffect(() => {
    const visibleGroupIds = new Set(visibleGroups.map((g) => g.id));
    type Item = { id: string; group_id: string | null; board_x: number | null; board_y: number | null };
    const items: Item[] = [...agents, ...visibleTriggers];
    const layout = layeredLayout(items.filter((n) => !n.group_id || !visibleGroupIds.has(n.group_id)).map((n) => n.id), links);
    setNodes((prev) => {
      const prevById = new Map(prev.map((n) => [n.id, n]));
      // a collapsed group lying under an open one is hidden by it: it takes no clicks, so a tap on the
      // open group's background pans the board instead of grabbing the card underneath
      const openRects = visibleGroups.filter((g) => !g.collapsed).map((g) => ({ x: g.x, y: g.y, w: g.width, h: g.height }));
      const covered = (g: BoardGroup) => {
        const w = COLLAPSED_W, h = collapsedH(g);
        return openRects.some((o) => g.x < o.x + o.w && o.x < g.x + w && g.y < o.y + o.h && o.y < g.y + h);
      };
      const boxNodes: BoxNode[] = visibleGroups.map((g) => {
        const old = prevById.get(g.id);
        // a frame moved or resized elsewhere (auto layout, another browser) follows the server
        const key = `${g.x},${g.y},${g.width},${g.height},${!!g.collapsed}`;
        const moved = serverPos.current.has(g.id) && serverPos.current.get(g.id) !== key;
        serverPos.current.set(g.id, key);
        const keep = old && !moved;
        return {
          ...old, // keep React Flow's internal fields (measured, dragging, resizing)
          id: g.id,
          type: "box",
          position: keep ? old.position : { x: g.x, y: g.y },
          width: g.collapsed ? COLLAPSED_W : keep ? old.width ?? g.width : g.width,
          height: g.collapsed ? collapsedH(g) : keep ? old.height ?? g.height : g.height,
          dragHandle: g.collapsed ? undefined : ".box-label",
          className: g.collapsed ? `board-box collapsed${covered(g) ? " covered" : ""}` : "board-box",
          zIndex: g.collapsed ? 10 : 20, // an open group lies on top of the collapsed ones next to it
          data: { group: g, dropTarget: old?.type === "box" ? old.data.dropTarget : false, members: membersOf(g.id), onToggle: toggleGroup, onEdit: setEditingGroup, onResized },
        };
      });
      const slotInGroup = new Map<string, number>();
      const place = (n: Item) => {
        let parent: string | null = n.group_id;
        if (pending.current.has(n.id)) {
          if (pending.current.get(n.id) === n.group_id) pending.current.delete(n.id);
          else parent = pending.current.get(n.id)!;
        }
        if (parent && !visibleGroupIds.has(parent)) parent = null;
        const old = prevById.get(n.id);
        const key = `${n.board_x},${n.board_y},${n.group_id}`;
        const movedElsewhere = serverPos.current.has(n.id) && serverPos.current.get(n.id) !== key && !pending.current.has(n.id);
        serverPos.current.set(n.id, key);
        let position: { x: number; y: number };
        if (old && (old.parentId ?? null) === parent && !(movedElsewhere && n.board_x != null)) {
          position = old.position;
        } else if (n.board_x != null && n.board_y != null) {
          const own = n.group_id ? groupById.get(n.group_id) : undefined;
          // stored relative to its group; shown absolute when that group isn't on this board
          position = own && !parent ? { x: own.x + n.board_x, y: own.y + n.board_y } : { x: n.board_x, y: n.board_y };
        } else if (parent) {
          const slot = slotInGroup.get(parent) ?? 0;
          slotInGroup.set(parent, slot + 1);
          position = { x: 24, y: 56 + slot * 130 };
        } else {
          position = layout.get(n.id)!;
        }
        return { old, parent, position };
      };
      const agentNodes: AgentNode[] = agents.map((a) => {
        const { old, parent, position } = place(a);
        return {
          ...old,
          id: a.id,
          type: "agent",
          position,
          parentId: parent ?? undefined,
          hidden: !!parent && collapsedIds.has(parent),
          zIndex: 30, // same layer whether grouped or not; groups stay below
          data: { agent: a, project: projectById.get(a.project_id), fsRoot, showProject, scheduled: scheduled.get(a.id) ?? null },
        } as AgentNode;
      });
      const triggerNodes: TriggerNode[] = visibleTriggers.map((t) => {
        const { old, parent, position } = place(t);
        const firing = !!t.last_fired && t.last_fired.result === "queued";
        return { ...old, id: t.id, type: "trigger", position, parentId: parent ?? undefined, hidden: !!parent && collapsedIds.has(parent), zIndex: 30, data: { trigger: t, firing } } as TriggerNode;
      });
      return [...boxNodes, ...agentNodes, ...triggerNodes]; // parents must precede children
    });
  }, [agents, visibleTriggers, links, visibleGroups, groupById, projectById, fsRoot, showProject, scheduled, onResized, setNodes, collapsedIds, membersOf, toggleGroup]);

  // Highlight the frame a node is being dragged over (touches only the frames' data).
  useEffect(() => {
    setNodes((ns) =>
      ns.map((n) =>
        n.type === "box" && n.data.dropTarget !== (n.id === dropTarget) ? { ...n, data: { ...n.data, dropTarget: n.id === dropTarget } } : n,
      ),
    );
  }, [dropTarget, setNodes]);

  // Live geometry (absolute rect) of every node, for picking the shortest connection points.
  const rects = useMemo(() => {
    const byId = new Map(nodes.map((n) => [n.id, n]));
    const m = new Map<string, { x: number; y: number; w: number; h: number }>();
    for (const n of nodes) {
      if (n.type === "box") {
        if (n.data.group.collapsed) m.set(n.id, { x: n.position.x, y: n.position.y, w: COLLAPSED_W, h: collapsedH(n.data.group) });
        continue;
      }
      const p = n.parentId ? byId.get(n.parentId) : undefined;
      m.set(n.id, {
        x: n.position.x + (p?.position.x ?? 0),
        y: n.position.y + (p?.position.y ?? 0),
        w: n.measured?.width ?? (n.type === "trigger" ? TRIGGER_W : NODE_W),
        h: n.measured?.height ?? (n.type === "trigger" ? 60 : 90),
      });
    }
    return m;
  }, [nodes]);

  /** Outgoing leaves right or bottom, incoming enters left or top: whichever pair is closest. */
  const handlesFor = useCallback(
    (from: string, to: string) => {
      const a = rects.get(from);
      const b = rects.get(to);
      if (!a || !b) return { sourceHandle: "r", targetHandle: "l" };
      const outs = { r: [a.x + a.w, a.y + a.h / 2], b: [a.x + a.w / 2, a.y + a.h] } as const;
      const ins = { l: [b.x, b.y + b.h / 2], t: [b.x + b.w / 2, b.y] } as const;
      let best = { sourceHandle: "r", targetHandle: "l" };
      let bestD = Infinity;
      for (const [sh, [sx, sy]] of Object.entries(outs)) {
        for (const [th, [tx, ty]] of Object.entries(ins)) {
          const d = Math.hypot(tx - sx, ty - sy);
          if (d < bestD - 0.5) {
            bestD = d;
            best = { sourceHandle: sh, targetHandle: th };
          }
        }
      }
      return best;
    },
    [rects],
  );

  const edges: LinkEdge[] = useMemo(() => {
    // a member of a collapsed group is drawn as its group's card: links go to and from the card
    const shown = (id: string, groupId: string | null) => (groupId && collapsedIds.has(groupId) ? groupId : id);
    const seen = new Set<string>();
    const out: LinkEdge[] = [];
    const push = (id: string, from: string, to: string, data: LinkEdgeData, marker: LinkEdge["markerEnd"]) => {
      if (from === to || seen.has(`${from}>${to}`)) return; // inside one collapsed group, or already drawn
      seen.add(`${from}>${to}`);
      out.push({ id, source: from, target: to, ...handlesFor(from, to), type: "link", zIndex: 25, markerEnd: marker, data });
    };
    for (const t of visibleTriggers) {
      const color = t.color || TRIGGER_COLOR;
      const marker = { type: MarkerType.ArrowClosed, color: t.enabled ? color : C.faint, width: 16, height: 16 };
      const tNode = shown(t.id, t.group_id);
      const src = t.source_id ? agentById.get(t.source_id) : undefined;
      if (t.when === "after" && src) {
        push(`${t.id}:in`, shown(src.id, src.group_id), tNode, { trigger: t, color: src.color, active: src.runtime.status === "busy" }, marker);
      }
      for (const id of t.target_ids) {
        const tgt = agentById.get(id);
        if (!tgt) continue;
        push(`${t.id}:out:${id}`, tNode, shown(id, tgt.group_id), { trigger: t, color, active: tgt.runtime.status === "busy" }, marker);
      }
    }
    return out;
  }, [visibleTriggers, agentById, handlesFor, collapsedIds]);

  /** Absolute position of a node from its live (relative) position; internals lag behind during a drag. */
  const absoluteOf = useCallback(
    (n: BoardNode) => {
      const parent = n.parentId ? rf.getNode(n.parentId) : undefined;
      return parent ? { x: parent.position.x + n.position.x, y: parent.position.y + n.position.y } : n.position;
    },
    [rf],
  );

  /** The group frame under a node's centre, if any (only frames of the node's project). */
  const boxUnder = useCallback(
    (n: BoardNode): BoxNode | undefined => {
      const abs = absoluteOf(n);
      const cx = abs.x + (n.measured?.width ?? NODE_W) / 2;
      const cy = abs.y + (n.measured?.height ?? 90) / 2;
      const projectId = n.type === "agent" ? n.data.agent.project_id : n.type === "trigger" ? n.data.trigger.project_id : null;
      const boxes = rf.getNodes().filter((x): x is BoxNode => x.type === "box" && !x.data.group.collapsed && x.data.group.project_id === projectId);
      // topmost frame wins, matching paint order
      return [...boxes].reverse().find((b) => {
        const w = b.measured?.width ?? b.width ?? 0;
        const h = b.measured?.height ?? b.height ?? 0;
        return cx >= b.position.x && cx <= b.position.x + w && cy >= b.position.y && cy <= b.position.y + h;
      });
    },
    [rf, absoluteOf],
  );

  const onNodeDrag = useCallback(
    (_: unknown, node: BoardNode) => {
      if (node.type === "box") return;
      const id = boxUnder(node)?.id ?? null;
      setDropTarget((cur) => (cur === id ? cur : id));
    },
    [boxUnder],
  );

  const onNodeDragStop = useCallback(
    (_: unknown, __: BoardNode, dragged: BoardNode[]) => {
      setDropTarget(null);
      for (const n of dragged) {
        if (n.type === "box") {
          api.updateGroup(n.id, round(n.position)).catch(() => {});
          continue;
        }
        const box = boxUnder(n);
        const newParent = box?.id ?? null;
        if (newParent === (n.parentId ?? null)) {
          const p = round(n.position);
          savePosition(n.id, { board_x: p.x, board_y: p.y });
          continue;
        }
        // moved into, out of, or between groups: re-parent and convert coordinates
        const abs = absoluteOf(n);
        const rel = round(box ? { x: abs.x - box.position.x, y: abs.y - box.position.y } : abs);
        pending.current.set(n.id, newParent);
        setNodes((ns) => {
          const next = ns.map((x) => (x.id === n.id ? ({ ...x, parentId: newParent ?? undefined, position: rel } as BoardNode) : x));
          return [...next.filter((x) => x.type === "box"), ...next.filter((x) => x.type !== "box")];
        });
        savePosition(n.id, { group_id: newParent, board_x: rel.x, board_y: rel.y }).then(onChanged);
      }
    },
    [boxUnder, absoluteOf, setNodes, savePosition, onChanged],
  );

  // "New group" may come while the board is still loading (e.g. from the list view): wait until the
  // nodes are measured and the view is fitted, so the free spot is found among the real nodes
  const nodesReady = useNodesInitialized();
  useEffect(() => {
    if (!groupRequest || scope.kind !== "project" || !nodesReady) return;
    const t = setTimeout(() => {
      onGroupRequestDone?.();
      void addGroup();
    }, 60);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [groupRequest, nodesReady]);

  /** The free place nearest to (x, y) for a w x h box: nothing on the board under it (with a margin).
   *  Searches rings of candidate positions around the wanted one. */
  function freeSpot(x: number, y: number, w: number, h: number): { x: number; y: number } {
    const GAP = 32;
    const taken = rf
      .getNodes()
      .filter((n) => !n.parentId && !n.hidden)
      .map((n) => ({ x: n.position.x, y: n.position.y, w: n.measured?.width ?? n.width ?? 240, h: n.measured?.height ?? n.height ?? 100 }));
    const free = (px: number, py: number) =>
      taken.every((r) => px + w + GAP <= r.x || r.x + r.w + GAP <= px || py + h + GAP <= r.y || r.y + r.h + GAP <= py);
    if (free(x, y)) return { x, y };
    const step = 60;
    for (let ring = 1; ring <= 60; ring++) {
      const options: { x: number; y: number; d: number }[] = [];
      for (let i = -ring; i <= ring; i++) {
        for (const [dx, dy] of [[i, -ring], [i, ring], [-ring, i], [ring, i]]) {
          options.push({ x: x + dx * step, y: y + dy * step, d: Math.hypot(dx, dy) });
        }
      }
      options.sort((a, b) => a.d - b.d);
      const hit = options.find((o) => free(o.x, o.y));
      if (hit) return { x: hit.x, y: hit.y };
    }
    // a very full board: below everything
    return { x, y: Math.max(...taken.map((r) => r.y + r.h)) + GAP };
  }

  async function addGroup() {
    if (scope.kind !== "project") return;
    const rect = wrapRef.current!.getBoundingClientRect();
    const c = rf.screenToFlowPosition({ x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 });
    const color = SWATCHES[(groups.length + 3) % SWATCHES.length];
    const W = 560, H = 360;
    let spot = freeSpot(c.x - W / 2, c.y - H / 2, W, H);
    if (grid) spot = { x: Math.round(spot.x / GRID) * GRID, y: Math.round(spot.y / GRID) * GRID };
    const g = await api.createGroup({
      name: `Group ${groups.length + 1}`,
      color,
      project_id: scope.id,
      x: Math.round(spot.x),
      y: Math.round(spot.y),
      width: W,
      height: H,
    });
    onChanged();
    // bring it into view when the free spot is off screen
    const tl = rf.flowToScreenPosition(spot);
    const br = rf.flowToScreenPosition({ x: spot.x + W, y: spot.y + H });
    if (tl.x < rect.left || tl.y < rect.top || br.x > rect.right || br.y > rect.bottom) {
      rf.setCenter(spot.x + W / 2, spot.y + H / 2, { zoom: rf.getZoom(), duration: 300 });
    }
    setEditingGroup(g);
  }

  function groupDeleted(g: BoardGroup) {
    // members keep their place on screen: make their positions absolute right away
    setNodes((ns) =>
      ns
        .filter((n) => n.id !== g.id)
        .map((n) => {
          if (n.parentId !== g.id) return n;
          pending.current.set(n.id, null);
          return { ...n, parentId: undefined, position: { x: n.position.x + g.x, y: n.position.y + g.y } } as BoardNode;
        }),
    );
    setEditingGroup(null);
    onChanged();
  }

  const handleConnect = useCallback(
    async (c: Connection) => {
      if (!c.source || !c.target || c.source === c.target) return;
      const srcTrigger = triggerById.get(c.source);
      const tgtTrigger = triggerById.get(c.target);
      try {
        if (srcTrigger && agentById.has(c.target)) {
          // trigger -> node: one more target
          if (!srcTrigger.target_ids.includes(c.target)) {
            await api.updateTrigger(srcTrigger.id, { target_ids: [...srcTrigger.target_ids, c.target] });
            onChanged();
          }
        } else if (tgtTrigger && agentById.has(c.source)) {
          // node -> "after" trigger: becomes its source
          await api.updateTrigger(tgtTrigger.id, { source_id: c.source });
          onChanged();
        } else if (agentById.has(c.source) && agentById.has(c.target)) {
          const a = rf.getNode(c.source)!;
          const b = rf.getNode(c.target)!;
          const pa = absoluteOf(a);
          const pb = absoluteOf(b);
          onConnect(c.source, c.target, round({ x: (pa.x + pb.x + NODE_W - TRIGGER_W) / 2, y: (pa.y + pb.y) / 2 + 10 }));
        }
      } catch (e) {
        message.error((e as Error).message);
      }
    },
    [triggerById, agentById, rf, absoluteOf, onConnect, onChanged, message],
  );

  // dropped on empty board: a menu to create the next node there (connected to where the drag began)
  const handleConnectEnd = useCallback(
    (event: MouseEvent | TouchEvent, state: { isValid: boolean | null; toNode: unknown; fromNode: { id: string } | null; fromHandle: { type: string } | null }) => {
      if (!onConnectToEmpty || state.isValid || state.toNode || !state.fromNode || state.fromHandle?.type !== "source") return;
      const pt = "changedTouches" in event ? event.changedTouches[0] : event;
      const from = state.fromNode.id;
      const kind = triggerById.has(from) ? "trigger" : agentById.has(from) ? "node" : null;
      if (!kind) return;
      let at = rf.screenToFlowPosition({ x: pt.clientX, y: pt.clientY });
      if (gridRef.current) at = { x: Math.round(at.x / GRID) * GRID, y: Math.round(at.y / GRID) * GRID };
      onConnectToEmpty(from, kind, round({ x: at.x, y: at.y - 30 }), { x: pt.clientX, y: pt.clientY });
    },
    [onConnectToEmpty, triggerById, agentById, rf],
  );

  const isValidConnection = useCallback(
    (c: Connection | Edge) => {
      if (c.source === c.target) return false;
      const st = triggerById.get(c.source!);
      const tt = triggerById.get(c.target!);
      if (st && tt) return false;
      if (tt) return tt.when === "after";
      const sa = agentById.get(c.source!);
      const ta = agentById.get(c.target!);
      if (sa && ta) return sa.project_id === ta.project_id;
      return true;
    },
    [triggerById, agentById],
  );

  return (
    <div className="board-wrap" ref={wrapRef}>
      <ReactFlow<BoardNode, LinkEdge>
        nodes={nodes}
        edges={edges}
        nodeTypes={nodeTypes}
        edgeTypes={edgeTypes}
        snapToGrid={grid}
        snapGrid={[GRID, GRID]}
        onNodesChange={onNodesChange}
        onNodeDrag={onNodeDrag}
        onNodeDragStop={onNodeDragStop}
        onNodeClick={(_, node) => {
          if (node.type === "agent") onOpen(node.data.agent);
          else if (node.type === "trigger") onOpenTrigger(node.data.trigger);
        }}
        onEdgeClick={(_, edge) => edge.data && onOpenTrigger(edge.data.trigger)}
        onConnect={handleConnect}
        onConnectEnd={handleConnectEnd}
        isValidConnection={isValidConnection}
        forceColorMode="dark"
        zIndexMode="manual" // collapsed groups 10 < open groups 20 < links 25 < nodes 30, grouped or not
        defaultViewport={initialViewport}
        onMoveEnd={(_, viewport) => saveBoardViewport(viewportScope, viewport)}
        fitView={!initialViewport}
        fitViewOptions={{ padding: 0.2, maxZoom: 1.1 }}
        minZoom={0.25}
        maxZoom={1.6}
        nodeDragThreshold={4}
        deleteKeyCode={null}
      >
        {grid && <Background variant={BackgroundVariant.Dots} gap={GRID} size={1.5} color="#3a4256" />}
        <Panel position="top-left">
          <Flex gap={4} className="board-tools">
            {scope.kind === "project" && (
              <Tooltip title="Auto layout: arrange the nodes outside groups along the triggers; groups stay as they are">
                <Button size="small" icon={<ApartmentOutlined />} loading={arranging} onClick={autoLayout} aria-label="Auto layout" />
              </Tooltip>
            )}
            <Tooltip title={grid ? "Grid on: nodes and groups snap to it. Click to turn off" : "Grid off. Click to show it and snap to it"}>
              <Button
                size="small"
                icon={<NumberOutlined />}
                onClick={toggleGrid}
                aria-label="Grid"
                aria-pressed={grid}
                className={grid ? "board-tool-on" : undefined}
              />
            </Tooltip>
          </Flex>
        </Panel>
        <Controls showInteractive={false}>
          <ControlButton
            onClick={toggleMiniMap}
            title={miniMap ? "Hide mini map" : "Show mini map"}
            aria-pressed={miniMap}
            className={miniMap ? "minimap-toggle on" : "minimap-toggle"}
          >
            <CompassOutlined />
          </ControlButton>
        </Controls>
        {miniMap && <MiniMap
          pannable
          zoomable
          nodeColor={(n) =>
            n.type === "box" ? "transparent" : n.type === "trigger" ? TRIGGER_COLOR : (n.data as AgentNodeData).agent.color
          }
          nodeStrokeColor={(n) => (n.type === "box" ? (n.data as BoxNodeData).group.color : "transparent")}
          nodeStrokeWidth={3}
          maskColor="rgba(11,13,17,0.7)"
          style={{ background: C.panel }}
        />}
      </ReactFlow>
      {editingGroup && (
        <GroupDialog
          group={editingGroup}
          onClose={() => setEditingGroup(null)}
          onSaved={() => {
            setEditingGroup(null);
            onChanged();
          }}
          onDeleted={groupDeleted}
        />
      )}
    </div>
  );
}

export default function Board(props: Props) {
  return (
    <ReactFlowProvider key={props.scope.kind === "project" ? props.scope.id : "all"}>
      <BoardInner {...props} />
    </ReactFlowProvider>
  );
}
