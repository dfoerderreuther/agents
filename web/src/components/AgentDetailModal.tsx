import { Flex, Modal, Tag, Typography } from "antd";
import { ArrowLeftOutlined, ArrowRightOutlined, ThunderboltFilled } from "@ant-design/icons";
import type { Agent, Project, Trigger } from "../lib/api";
import { relTime } from "../lib/format";
import AgentCard from "./AgentCard";

interface Props {
  agent: Agent;
  agents: Agent[];
  triggers: Trigger[];
  project?: Project;
  fsRoot: string;
  onClose: () => void;
  onChange: () => void;
  onEdit: () => void;
  onEditTrigger: (t: Trigger) => void;
}

/** The board's detail view: the full agent card (terminal + controls) in a modal. */
export default function AgentDetailModal({ agent, agents, triggers, project, fsRoot, onClose, onChange, onEdit, onEditTrigger }: Props) {
  const byId = new Map(agents.map((a) => [a.id, a]));
  const outgoing = triggers.filter((t) => t.source_id === agent.id);
  const incoming = triggers.filter((t) => t.target_id === agent.id);

  const row = (t: Trigger, dir: "in" | "out") => {
    const other = byId.get(dir === "out" ? t.target_id : t.source_id);
    if (!other) return null;
    return (
      <Tag
        key={t.id}
        onClick={() => onEditTrigger(t)}
        style={{ cursor: "pointer", padding: "3px 10px", opacity: t.enabled ? 1 : 0.55 }}
        icon={dir === "out" ? <ArrowRightOutlined /> : <ArrowLeftOutlined />}
      >
        <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
          <span className="swatch" style={{ background: other.color, width: 8, height: 8 }} />
          {other.name}
          <span className="mono" style={{ fontSize: 11, color: "#8a93a6" }}>{t.pattern || "on finish"}</span>
          {t.last_fired && <span style={{ fontSize: 11, color: "#5d6576" }}>· {relTime(t.last_fired.at)}</span>}
        </span>
      </Tag>
    );
  };

  const footer =
    outgoing.length || incoming.length ? (
      <Flex wrap gap={8} align="center" style={{ padding: "12px 16px", borderTop: "1px solid #1b2029" }}>
        <ThunderboltFilled style={{ color: agent.color }} />
        <Typography.Text type="secondary" style={{ fontSize: 12, marginRight: 4 }}>Triggers</Typography.Text>
        {outgoing.map((t) => row(t, "out"))}
        {incoming.map((t) => row(t, "in"))}
      </Flex>
    ) : (
      <div style={{ padding: "10px 16px", borderTop: "1px solid #1b2029" }}>
        <Typography.Text type="secondary" style={{ fontSize: 12 }}>
          <ThunderboltFilled /> No triggers. On the board, drag from this agent's right handle to another agent to add one.
        </Typography.Text>
      </div>
    );

  return (
    <Modal
      open
      onCancel={onClose}
      footer={null}
      width="min(1240px, 94vw)"
      centered
      destroyOnHidden
      closable={false}
      styles={{ container: { padding: 0, overflow: "hidden" } }}
    >
      <AgentCard
        variant="modal"
        agent={agent}
        project={project}
        showProject
        fsRoot={fsRoot}
        onChange={onChange}
        onEdit={onEdit}
        onToggle={() => {}}
        footer={footer}
      />
    </Modal>
  );
}
