import { useState } from "react";
import { App, Flex, Modal, Tabs, Tag, Typography } from "antd";
import { ArrowLeftOutlined, ArrowRightOutlined, CodeOutlined, HistoryOutlined, SettingOutlined, ThunderboltFilled } from "@ant-design/icons";
import type { Agent, Project, Trigger } from "../lib/api";
import { relTime } from "../lib/format";
import { NODE_MODAL_WIDTH } from "../lib/nodeLayout";
import AgentCard from "./AgentCard";
import AgentDialog from "./AgentDialog";
import ProjectHistory from "./ProjectHistory";
import { WHEN_ICON, triggerSummary } from "./Board";

interface Props {
  agent: Agent;
  agents: Agent[];
  triggers: Trigger[];
  project?: Project;
  projects: Project[];
  fsRoot: string;
  onClose: () => void;
  onChange: () => void;
  onEditTrigger: (t: Trigger) => void;
}

/** The board's detail view: the full agent card (terminal + controls) in a modal. */
type NodeTab = "main" | "history" | "config";

export default function AgentDetailModal({ agent, agents, triggers, project, projects, fsRoot, onClose, onChange, onEditTrigger }: Props) {
  const [tab, setTab] = useState<NodeTab>("main");
  const { message } = App.useApp();
  const byId = new Map(agents.map((a) => [a.id, a]));
  const outgoing = triggers.filter((t) => t.when === "after" && t.source_id === agent.id);
  const incoming = triggers.filter((t) => t.target_ids.includes(agent.id));

  const row = (t: Trigger, dir: "in" | "out") => {
    const others = dir === "out" ? t.target_ids.map((id) => byId.get(id)).filter(Boolean) : t.source_id ? [byId.get(t.source_id)].filter(Boolean) : [];
    const Icon = WHEN_ICON[t.when];
    return (
      <Tag
        key={`${dir}${t.id}`}
        onClick={() => onEditTrigger(t)}
        style={{ cursor: "pointer", padding: "3px 10px", opacity: t.enabled ? 1 : 0.55 }}
        icon={dir === "out" ? <ArrowRightOutlined /> : <ArrowLeftOutlined />}
      >
        <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
          <Icon style={{ color: "#ffb84d" }} />
          {t.name}
          {others.map((o) => (
            <span key={o!.id} style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
              <span className="swatch" style={{ background: o!.color, width: 8, height: 8 }} />
              {o!.name}
            </span>
          ))}
          <span className="mono" style={{ fontSize: 11, color: "#8a93a6" }}>{triggerSummary(t)}</span>
          {t.last_fired && <span style={{ fontSize: 11, color: "#5d6576" }}>· {relTime(t.last_fired.at)}</span>}
        </span>
      </Tag>
    );
  };

  const triggerRow =
    outgoing.length || incoming.length ? (
      <Flex wrap gap={8} align="center" style={{ padding: "12px 16px", borderTop: "1px solid #1b2029" }}>
        <ThunderboltFilled style={{ color: agent.color }} />
        <Typography.Text type="secondary" style={{ fontSize: 12, marginRight: 4 }}>Triggers</Typography.Text>
        {incoming.map((t) => row(t, "in"))}
        {outgoing.map((t) => row(t, "out"))}
      </Flex>
    ) : (
      <div style={{ padding: "10px 16px", borderTop: "1px solid #1b2029" }}>
        <Typography.Text type="secondary" style={{ fontSize: 12 }}>
          <ThunderboltFilled /> No triggers. On the board, drag from this node's right handle to another node, or add one with New node → Trigger.
        </Typography.Text>
      </div>
    );
  const footer = triggerRow;
  return (
    <Modal
      open
      onCancel={onClose}
      footer={null}
      width={NODE_MODAL_WIDTH}
      centered
      destroyOnHidden
      closable={false}
      styles={{ container: { padding: 0, overflow: "hidden" } }}
    >
      <AgentCard
        tabs={
          <Tabs
            className="node-tabs"
            size="small"
            activeKey={tab}
            onChange={(k) => setTab(k as NodeTab)}
            items={[
              { key: "main", label: <span><CodeOutlined /> Main</span> },
              { key: "history", label: <span><HistoryOutlined /> History</span> },
              { key: "config", label: <span><SettingOutlined /> Configuration</span> },
            ]}
          />
        }
        panel={
          tab === "history" ? (
            <ProjectHistory projectId={agent.project_id} agents={agents} triggers={triggers} nodeId={agent.id} />
          ) : tab === "config" ? (
            <AgentDialog
              key={agent.id}
              inline
              agent={agent}
              projects={projects}
              defaultProjectId={agent.project_id}
              fsRoot={fsRoot}
              onClose={() => setTab("main")}
              onSaved={() => {
                message.success("Saved");
                onChange();
              }}
              onDeleted={() => {
                onClose();
                onChange();
              }}
            />
          ) : undefined
        }
        variant="modal"
        agent={agent}
        project={project}
        showProject
        fsRoot={fsRoot}
        onChange={onChange}
        onEdit={() => setTab("config")}
        onToggle={() => {}}
        footer={footer}
      />
    </Modal>
  );
}
