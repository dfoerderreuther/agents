import { Empty, Tag, Tooltip } from "antd";
import { ClockCircleOutlined, InboxOutlined, PauseCircleOutlined, WarningFilled } from "@ant-design/icons";
import type { Agent, Project, Trigger } from "../lib/api";
import { relTime, shortPath } from "../lib/format";
import { C } from "../theme";

type Tab = "config" | "inbox";

interface Props {
  projects: Project[];
  agents: Agent[];
  triggers: Trigger[];
  fsRoot: string;
  onOpen: (projectId: string, tab: Tab) => void;
}

/** "All projects": one card per project with what needs attention; a click opens the project. */
export default function ProjectOverview({ projects, agents, triggers, fsRoot, onOpen }: Props) {
  if (!projects.length) return <Empty description="No projects yet" />;
  return (
    <div className="project-overview">
      {projects.map((p) => {
        const nodes = agents.filter((a) => a.project_id === p.id);
        const trigs = triggers.filter((t) => t.project_id === p.id);
        const running = nodes.filter((a) => a.runtime.status === "idle" || a.runtime.status === "busy").length;
        const working = nodes.filter((a) => a.runtime.status === "busy").length;
        const warnings = [...nodes.filter((a) => a.health), ...trigs.filter((t) => t.health)];
        const next = trigs
          .filter((t) => t.when === "schedule" && t.enabled && t.next_run)
          .map((t) => t.next_run as number)
          .sort((a, b) => a - b)[0];
        return (
          <div
            key={p.id}
            role="button"
            tabIndex={0}
            className="project-card"
            style={{ ["--project-color" as string]: p.color }}
            onClick={() => onOpen(p.id, "config")}
            onKeyDown={(e) => (e.key === "Enter" || e.key === " ") && onOpen(p.id, "config")}
          >
            <div className="project-card-head">
              <span className="project-card-bar" />
              <span className="project-card-name">{p.name}</span>
              {p.paused && <Tag icon={<PauseCircleOutlined />} variant="filled" style={{ marginInlineEnd: 0 }}>paused</Tag>}
            </div>
            {p.description && <div className="project-card-desc">{p.description}</div>}
            <div className="project-card-stats mono">
              <span><b>{nodes.length}</b> nodes</span>
              <span><b>{trigs.length}</b> triggers</span>
              <span><b style={{ color: running ? C.idle : undefined }}>{running}</b> running</span>
              <span><b style={{ color: working ? C.busy : undefined }}>{working}</b> working</span>
            </div>
            <div className="project-card-foot">
              {p.inbox_count > 0 && (
                <button
                  type="button"
                  className="project-card-chip inbox"
                  onClick={(e) => {
                    e.stopPropagation();
                    onOpen(p.id, "inbox");
                  }}
                >
                  <InboxOutlined /> {p.inbox_count} in inbox
                </button>
              )}
              {warnings.length > 0 && (
                <Tooltip title={warnings.map((w) => <div key={w.id}>{w.name}: {w.health!.message}</div>)}>
                  <span className="project-card-chip warn">
                    <WarningFilled /> {warnings.length} health warning{warnings.length === 1 ? "" : "s"}
                  </span>
                </Tooltip>
              )}
              {p.error && (
                <Tooltip title={p.error}>
                  <span className="project-card-chip warn"><WarningFilled /> configuration problem</span>
                </Tooltip>
              )}
              {next && !p.paused && (
                <span className="project-card-chip"><ClockCircleOutlined /> next run {relTime(next)}</span>
              )}
              <span className="project-card-path mono" title={p.folder}>{shortPath(p.folder, fsRoot)}</span>
            </div>
          </div>
        );
      })}
    </div>
  );
}
