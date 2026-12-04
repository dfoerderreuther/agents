import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Background,
  BackgroundVariant,
  BaseEdge,
  Controls,
  EdgeLabelRenderer,
  Handle,
  MarkerType,
  MiniMap,
  NodeResizer,
  Panel,
  Position,
  ReactFlow,
  ReactFlowProvider,
  getBezierPath,
  useNodesState,
  useReactFlow,
  type Connection,
  type Edge,
  type EdgeProps,
  type Node,
  type NodeProps,
} from "@xyflow/react";
import "@xyflow/react/dist/style.css";
import { Button, Flex, Form, Input, Modal, Popconfirm, Progress, Tooltip } from "antd";
import { BorderOutlined, ClockCircleFilled, DeleteOutlined, SettingOutlined, ThunderboltFilled } from "@ant-design/icons";
import { api, type Agent, type BoardGroup, type Project, type Trigger } from "../lib/api";
import { SWATCHES, clockTime, relTime, relativeTo, shortPath } from "../lib/format";
import { C } from "../theme";
import StatusBadge from "./StatusBadge";
import { meterColor } from "./UsageWidget";

type AgentNodeData = { agent: Agent; project?: Project; fsRoot: string; showProject: boolean };
type AgentNode = Node<AgentNodeData, "agent">;
type BoxNodeData = {
  group: BoardGroup;
  dropTarget: boolean;
  onEdit: (g: BoardGroup) => void;
  onResized: (id: string, r: { x: number; y: number; width: number; height: number }) => void;
};
type BoxNode = Node<BoxNodeData, "box">;
type BoardNode = AgentNode | BoxNode;
type TriggerEdgeData = { trigger: Trigger; color: string; busy: boolean };
type TriggerEdge = Edge<TriggerEdgeData, "trigger">;

const NODE_W = 236;

/** Which board scope is shown: every agent, one project, or agents without a project. */
export type BoardScope = { kind: "all" } | { kind: "none" } | { kind: "project"; id: string };

function AgentNodeView({ data, selected }: NodeProps<AgentNode>) {
  const { agent, project, fsRoot, showProject } = data;
  const status = agent.runtime.status;
  const running = status === "idle" || status === "busy";
  const rel = project ? relativeTo(agent.home_dir, project.folder) : null;
  const ctx = running ? agent.telemetry?.context_pct : null;
  return (
    <div
      className={`board-node ${status === "busy" ? "busy" : ""}`}
      style={{
        width: NODE_W,
        borderColor: selected ? agent.color : `color-mix(in srgb, ${agent.color} ${status === "busy" ? 55 : 22}%, ${C.border})`,
        ["--node-color" as string]: agent.color,
      }}
    >
      <Handle type="target" position={Position.Left} className="board-handle" />
      <div className="board-node-bar" style={{ background: agent.color }} />
      <div style={{ padding: "10px 12px 10px 14px" }}>
        <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
          <span style={{ fontWeight: 600, fontSize: 14, flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
            {agent.name}
          </span>
          {agent.mode === "shell" && (
            <Tooltip title={agent.command ? `Shell · ${agent.command}` : "Shell"}>
              <span className="mono" style={{ fontSize: 10, color: C.muted, border: `1px solid ${C.border}`, borderRadius: 4, padding: "0 4px" }}>&gt;_</span>
            </Tooltip>
          )}
          {agent.mode === "headless" && (
            <Tooltip title="Headless: runs claude -p per prompt">
              <span className="mono" style={{ fontSize: 10, color: C.muted, border: `1px solid ${C.border}`, borderRadius: 4, padding: "0 4px" }}>-p</span>
            </Tooltip>
          )}
          {agent.cron_enabled && agent.next_run && (
            <Tooltip title={<><div className="mono">{agent.cron_expr}</div>next {clockTime(agent.next_run)} · {relTime(agent.next_run)}</>}>
              <ClockCircleFilled style={{ color: agent.color, fontSize: 14 }} />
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
      <Handle type="source" position={Position.Right} className="board-handle" />
    </div>
  );
}

/** Group frame: dashed outline, coloured label (the drag handle), no fill. */
function BoxNodeView({ id, data, selected }: NodeProps<BoxNode>) {
  const { group, dropTarget, onEdit, onResized } = data;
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
        <div className="box-label" style={{ background: group.color }} onDoubleClick={() => onEdit(group)}>
          <span>{group.name}</span>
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

function TriggerEdgeView(props: EdgeProps<TriggerEdge>) {
  const { id, sourceX, sourceY, targetX, targetY, sourcePosition, targetPosition, data, markerEnd, selected } = props;
  const [path, labelX, labelY] = getBezierPath({ sourceX, sourceY, sourcePosition, targetX, targetY, targetPosition });
  const t = data!.trigger;
  const color = t.enabled ? data!.color : C.faint;
  return (
    <>
      <BaseEdge
        id={id}
        path={path}
        markerEnd={markerEnd}
        style={{ stroke: color, strokeWidth: selected ? 2.4 : 1.6, strokeDasharray: t.enabled ? undefined : "5 5", opacity: t.enabled ? 0.9 : 0.6 }}
        className={data!.busy && t.enabled ? "edge-flow" : undefined}
      />
      <EdgeLabelRenderer>
        <div
          className="edge-label nodrag nopan"
          style={{ transform: `translate(-50%, -50%) translate(${labelX}px, ${labelY}px)`, borderColor: `color-mix(in srgb, ${color} 45%, transparent)` }}
        >
          <ThunderboltFilled style={{ color, fontSize: 10 }} />
          {t.pattern ? <span className="mono">{t.pattern}</span> : <span>on finish</span>}
          {t.last_fired && <span style={{ color: C.faint }}>· {relTime(t.last_fired.at)}</span>}
        </div>
      </EdgeLabelRenderer>
    </>
  );
}

const nodeTypes = { agent: AgentNodeView, box: BoxNodeView };
const edgeTypes = { trigger: TriggerEdgeView };

/** Layered default layout for boxes never placed by hand: trigger sources left, targets right. */
function layeredLayout(agents: Agent[], triggers: Trigger[]) {
  const ids = new Set(agents.map((a) => a.id));
  const edges = triggers.filter((t) => ids.has(t.source_id) && ids.has(t.target_id));
  const depth = new Map(agents.map((a) => [a.id, 0]));
  for (let i = 0; i < agents.length; i++) {
    let changed = false;
    for (const e of edges) {
      const d = Math.min(depth.get(e.source_id)! + 1, agents.length);
      if (d > depth.get(e.target_id)!) {
        depth.set(e.target_id, d);
        changed = true;
      }
    }
    if (!changed) break; // cycles stop at the iteration cap
  }
  const rowInLayer = new Map<number, number>();
  const pos = new Map<string, { x: number; y: number }>();
  for (const a of agents) {
    const d = depth.get(a.id)!;
    const row = rowInLayer.get(d) ?? 0;
    rowInLayer.set(d, row + 1);
    pos.set(a.id, { x: 60 + d * 340, y: 60 + row * 170 });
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
  const [saving, setSaving] = useState(false);
  async function save() {
    if (!name.trim()) return;
    setSaving(true);
    try {
      await api.updateGroup(group.id, { name: name.trim(), color });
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
            description="Its agents stay on the board."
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
  onConnect: (sourceId: string, targetId: string) => void;
  onEditTrigger: (trigger: Trigger) => void;
  onChanged: () => void;
}

function BoardInner({ agents, triggers, groups, scope, projectById, fsRoot, showProject, onOpen, onConnect, onEditTrigger, onChanged }: Props) {
  const rf = useReactFlow<BoardNode, TriggerEdge>();
  const wrapRef = useRef<HTMLDivElement>(null);
  const [nodes, setNodes, onNodesChange] = useNodesState<BoardNode>([]);
  const [dropTarget, setDropTarget] = useState<string | null>(null);
  const [editingGroup, setEditingGroup] = useState<BoardGroup | null>(null);
  // Group membership changed locally but not yet confirmed by a refresh: agent id -> group id | null.
  const pending = useRef(new Map<string, string | null>());

  const groupById = useMemo(() => new Map(groups.map((g) => [g.id, g])), [groups]);
  const visibleGroups = useMemo(
    () =>
      groups.filter(
        (g) =>
          scope.kind === "all" ||
          (scope.kind === "project" ? g.project_id === scope.id : !g.project_id) ||
          agents.some((a) => a.group_id === g.id),
      ),
    [groups, scope, agents],
  );

  const onResized = useCallback(
    (id: string, r: { x: number; y: number; width: number; height: number }) => {
      api.updateGroup(id, { x: Math.round(r.x), y: Math.round(r.y), width: Math.round(r.width), height: Math.round(r.height) }).catch(() => {});
      // resizing from the top/left edge shifts the members' relative positions
      for (const n of rf.getNodes()) {
        if (n.parentId === id) api.update(n.id, { board_x: Math.round(n.position.x), board_y: Math.round(n.position.y) }).catch(() => {});
      }
    },
    [rf],
  );

  // Sync server data into nodes. Local positions win (a 2s refresh never snaps a box back),
  // unless the node's group membership changed elsewhere.
  useEffect(() => {
    const visibleGroupIds = new Set(visibleGroups.map((g) => g.id));
    const layout = layeredLayout(agents.filter((a) => !a.group_id || !visibleGroupIds.has(a.group_id)), triggers);
    setNodes((prev) => {
      const prevById = new Map(prev.map((n) => [n.id, n]));
      const boxNodes: BoxNode[] = visibleGroups.map((g) => {
        const old = prevById.get(g.id);
        return {
          ...old, // keep React Flow's internal fields (measured, dragging, resizing)
          id: g.id,
          type: "box",
          position: old?.position ?? { x: g.x, y: g.y },
          width: old?.width ?? g.width,
          height: old?.height ?? g.height,
          dragHandle: ".box-label",
          className: "board-box",
          zIndex: 0,
          data: { group: g, dropTarget: old?.type === "box" ? old.data.dropTarget : false, onEdit: setEditingGroup, onResized },
        };
      });
      const slotInGroup = new Map<string, number>();
      const agentNodes: AgentNode[] = agents.map((a) => {
        let parent: string | null = a.group_id;
        if (pending.current.has(a.id)) {
          if (pending.current.get(a.id) === a.group_id) pending.current.delete(a.id);
          else parent = pending.current.get(a.id)!;
        }
        if (parent && !visibleGroupIds.has(parent)) parent = null;
        const old = prevById.get(a.id);
        let position: { x: number; y: number };
        if (old && (old.parentId ?? null) === parent) {
          position = old.position;
        } else if (a.board_x != null && a.board_y != null) {
          const own = a.group_id ? groupById.get(a.group_id) : undefined;
          // stored relative to its group; shown absolute when that group isn't on this board
          position = own && !parent ? { x: own.x + a.board_x, y: own.y + a.board_y } : { x: a.board_x, y: a.board_y };
        } else if (parent) {
          const slot = slotInGroup.get(parent) ?? 0;
          slotInGroup.set(parent, slot + 1);
          position = { x: 24, y: 56 + slot * 130 };
        } else {
          position = layout.get(a.id)!;
        }
        return {
          ...old,
          id: a.id,
          type: "agent",
          position,
          parentId: parent ?? undefined,
          zIndex: 10, // same layer whether grouped or not; frames stay below
          data: { agent: a, project: a.project_id ? projectById.get(a.project_id) : undefined, fsRoot, showProject },
        };
      });
      return [...boxNodes, ...agentNodes]; // parents must precede children
    });
  }, [agents, triggers, visibleGroups, groupById, projectById, fsRoot, showProject, onResized, setNodes]);

  // Highlight the frame an agent is being dragged over (touches only the frames' data).
  useEffect(() => {
    setNodes((ns) =>
      ns.map((n) =>
        n.type === "box" && n.data.dropTarget !== (n.id === dropTarget) ? { ...n, data: { ...n.data, dropTarget: n.id === dropTarget } } : n,
      ),
    );
  }, [dropTarget, setNodes]);

  const visibleIds = useMemo(() => new Set(agents.map((a) => a.id)), [agents]);
  const agentById = useMemo(() => new Map(agents.map((a) => [a.id, a])), [agents]);

  const edges: TriggerEdge[] = useMemo(
    () =>
      triggers
        .filter((t) => visibleIds.has(t.source_id) && visibleIds.has(t.target_id))
        .map((t) => {
          const src = agentById.get(t.source_id)!;
          const tgt = agentById.get(t.target_id)!;
          return {
            id: t.id,
            source: t.source_id,
            target: t.target_id,
            type: "trigger" as const,
            zIndex: 2,
            markerEnd: { type: MarkerType.ArrowClosed, color: t.enabled ? src.color : C.faint, width: 18, height: 18 },
            data: { trigger: t, color: src.color, busy: tgt.runtime.status === "busy" },
          };
        }),
    [triggers, visibleIds, agentById],
  );

  /** Absolute position of a node from its live (relative) position; internals lag behind during a drag. */
  const absoluteOf = useCallback(
    (n: BoardNode) => {
      const parent = n.parentId ? rf.getNode(n.parentId) : undefined;
      return parent ? { x: parent.position.x + n.position.x, y: parent.position.y + n.position.y } : n.position;
    },
    [rf],
  );

  /** The group frame under an agent's centre, if any. */
  const boxUnder = useCallback(
    (n: BoardNode): BoxNode | undefined => {
      const abs = absoluteOf(n);
      const cx = abs.x + (n.measured?.width ?? NODE_W) / 2;
      const cy = abs.y + (n.measured?.height ?? 90) / 2;
      const boxes = rf.getNodes().filter((x): x is BoxNode => x.type === "box");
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
      if (node.type !== "agent") return;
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
          api.update(n.id, { board_x: p.x, board_y: p.y }).catch(() => {});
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
        api.update(n.id, { group_id: newParent, board_x: rel.x, board_y: rel.y }).then(onChanged, () => {});
      }
    },
    [boxUnder, absoluteOf, setNodes, onChanged],
  );

  async function addGroup() {
    const rect = wrapRef.current!.getBoundingClientRect();
    const c = rf.screenToFlowPosition({ x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 });
    const color = SWATCHES[(groups.length + 3) % SWATCHES.length];
    const g = await api.createGroup({
      name: `Group ${groups.length + 1}`,
      color,
      project_id: scope.kind === "project" ? scope.id : null,
      x: Math.round(c.x - 280),
      y: Math.round(c.y - 180),
      width: 560,
      height: 360,
    });
    onChanged();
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
    (c: Connection) => {
      if (c.source && c.target && c.source !== c.target) onConnect(c.source, c.target);
    },
    [onConnect],
  );

  return (
    <div className="board-wrap" ref={wrapRef}>
      <ReactFlow<BoardNode, TriggerEdge>
        nodes={nodes}
        edges={edges}
        nodeTypes={nodeTypes}
        edgeTypes={edgeTypes}
        onNodesChange={onNodesChange}
        onNodeDrag={onNodeDrag}
        onNodeDragStop={onNodeDragStop}
        onNodeClick={(_, node) => node.type === "agent" && onOpen(node.data.agent)}
        onEdgeClick={(_, edge) => edge.data && onEditTrigger(edge.data.trigger)}
        onConnect={handleConnect}
        isValidConnection={(c) => c.source !== c.target}
        forceColorMode="dark"
        zIndexMode="manual" // frames 0 < trigger lines 2 < agents 10, grouped or not
        fitView
        fitViewOptions={{ padding: 0.2, maxZoom: 1.1 }}
        minZoom={0.25}
        maxZoom={1.6}
        nodeDragThreshold={4}
        deleteKeyCode={null}
      >
        <Background variant={BackgroundVariant.Dots} gap={22} size={1.2} color="#2a3040" />
        <Panel position="top-left">
          <Button size="small" icon={<BorderOutlined />} onClick={addGroup}>Group</Button>
        </Panel>
        <Controls showInteractive={false} />
        <MiniMap
          pannable
          zoomable
          nodeColor={(n) => (n.type === "box" ? "transparent" : (n.data as AgentNodeData).agent.color)}
          nodeStrokeColor={(n) => (n.type === "box" ? (n.data as BoxNodeData).group.color : "transparent")}
          nodeStrokeWidth={3}
          maskColor="rgba(11,13,17,0.7)"
          style={{ background: C.panel }}
        />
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
    <ReactFlowProvider>
      <BoardInner {...props} />
    </ReactFlowProvider>
  );
}
