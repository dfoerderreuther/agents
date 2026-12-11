import { useState } from "react";
import { Alert, App, Button, Card, Flex, Popconfirm, Progress, Tag, Tooltip, Typography } from "antd";
import {
  CaretRightFilled,
  LinkOutlined,
  WarningOutlined,
  ClockCircleOutlined,
  PauseCircleOutlined,
  PlayCircleOutlined,
  ReloadOutlined,
  SendOutlined,
  SettingOutlined,
  StopOutlined,
} from "@ant-design/icons";
import { api, isGitHubAgent, runsPerPrompt, type Agent, type Project } from "../lib/api";
import { clockTime, relTime, relativeTo, shortPath, uptime } from "../lib/format";
import { shellUrl, startWithShellUrl } from "../lib/shellUrl";
import { C } from "../theme";
import StatusBadge from "./StatusBadge";
import Terminal from "./Terminal";
import Transcript from "./Transcript";
import { meterColor } from "./UsageWidget";
import NodeIcon from "./NodeIcon";

interface Props {
  agent: Agent;
  project?: Project;
  /** Show a project tag (used in the cross-project view). */
  showProject?: boolean;
  fsRoot: string;
  onChange: () => void;
  onEdit: () => void;
  onToggle: () => void;
  /** "modal": always expanded, taller terminal, no collapse affordance. */
  variant?: "card" | "modal";
  footer?: React.ReactNode;
  /** Modal: tab bar under the header, and the panel of a non-main tab (the terminal stays mounted, hidden). */
  tabs?: React.ReactNode;
  panel?: React.ReactNode;
}

export default function AgentCard({ agent: rawAgent, project, showProject, fsRoot, onChange, onEdit, onToggle, variant = "card", footer, tabs, panel }: Props) {
  const modal = variant === "modal";
  const agent = modal ? { ...rawAgent, collapsed: false } : rawAgent;
  const { message } = App.useApp();
  const [pending, setPending] = useState<string | null>(null);
  const { status, started_at, exit_code } = agent.runtime;
  const headless = runsPerPrompt(agent);
  const isJob = agent.kind === "shell" && agent.run === "job";
  const hasSession = status !== "stopped";
  const running = status === "idle" || status === "busy";
  const t = agent.telemetry && running && !headless ? agent.telemetry : null;
  const rel = project ? relativeTo(agent.home_dir, project.folder) : null;
  const stop = (e?: React.MouseEvent) => e?.stopPropagation();
  const url = shellUrl(agent);

  async function act(name: string, fn: () => Promise<unknown>, ok?: string) {
    setPending(name);
    try {
      if (name === "start" || name === "restart") {
        const blockedUrl = await startWithShellUrl(agent, fn);
        if (blockedUrl) {
          message.warning(<>Browser blocked the new tab. <a href={blockedUrl} target="_blank" rel="noopener noreferrer">Open {agent.name}</a></>);
        }
      } else {
        await fn();
      }
      if (ok) message.success(ok);
      onChange();
    } catch (e) {
      message.error((e as Error).message);
    } finally {
      setPending(null);
    }
  }

  const title = (
    <Flex align="center" gap={12} style={{ minWidth: 0 }}>
      {!modal && (
        <CaretRightFilled
          style={{ color: C.faint, fontSize: 11, transition: "transform .2s", transform: agent.collapsed ? "none" : "rotate(90deg)" }}
        />
      )}
      <span className="agent-bar" style={{ background: agent.color, boxShadow: `0 0 14px ${agent.color}66` }} />
      <NodeIcon node={agent} />
      <div style={{ minWidth: 0, flex: 1 }}>
        <Flex align="center" gap={10}>
          <Typography.Text strong ellipsis style={{ fontSize: 15 }}>{agent.name}</Typography.Text>
          <StatusBadge status={status} exitCode={exit_code} />
          {agent.health && (
            <Tooltip title="Health check (only a warning: nothing was stopped)">
              <Tag color="warning" icon={<WarningOutlined />} style={{ marginInlineEnd: 0 }}>{agent.health.message}</Tag>
            </Tooltip>
          )}
        </Flex>
        <div className="agent-meta" style={{ marginTop: 3 }}>
          {showProject && project && (
            <span style={{ display: "inline-flex", alignItems: "center", gap: 6, color: "#c3c8d3" }}>
              <span className="swatch" style={{ background: project.color, width: 7, height: 7, borderRadius: 2 }} />
              {project.name}
            </span>
          )}
          <span className="path" title={agent.home_dir}>{rel != null ? `./${rel}` : shortPath(agent.home_dir, fsRoot)}</span>
          {agent.kind === "shell" && <Tooltip title={agent.command ? `${isJob ? "Job" : "Service"}: ${agent.command}` : "Shell"}><span>{isJob ? "job" : "shell"}</span></Tooltip>}
          {agent.mode === "headless" && <Tooltip title={`Runs claude -p per prompt · ${agent.permission_mode}${agent.allowed_tools ? ` · ${agent.allowed_tools}` : ""}`}><span>headless</span></Tooltip>}
          {isGitHubAgent(agent) && <Tooltip title={`GitHub Copilot ${headless ? "per prompt" : "in a live terminal"} · ${agent.permission_mode}`}><span>copilot{headless ? " -p" : ""}</span></Tooltip>}
          {agent.mode === "openrouter" && <Tooltip title={`OpenRouter · writes ${agent.output} to ./${agent.output_folder}`}><span>openrouter · {agent.output}</span></Tooltip>}
          {running && started_at && !headless && <span>up {uptime(started_at)}</span>}
          {t?.model ? <span>{t.model}</span> : agent.model && <span>{agent.model}</span>}
          {t?.context_pct != null && (
            <Tooltip title={`Context window ${Math.round(t.context_pct)}% used`}>
              <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                ctx
                <Progress percent={Math.round(t.context_pct)} showInfo={false} size={[40, 4]} strokeColor={meterColor(t.context_pct)} />
              </span>
            </Tooltip>
          )}
          {t?.cost_usd ? <span>${t.cost_usd.toFixed(2)}</span> : null}
        </div>
      </div>
    </Flex>
  );

  const extra = (
    <Flex align="center" gap={2} onClick={stop}>
      {url && (
        <Tooltip title={url}>
          <Button type="text" icon={<LinkOutlined />} href={url} target="_blank" rel="noopener noreferrer"
            aria-label={`Open ${agent.name} URL`} />
        </Tooltip>
      )}
      {agent.next_run && (
        <Tooltip
          title={
            <>
              <div>Next scheduled run</div>
              {agent.last_run && <div>last: {agent.last_run.result} ({relTime(agent.last_run.at)})</div>}
            </>
          }
        >
          <Tag icon={<ClockCircleOutlined style={{ color: agent.color }} />} className="mono" style={{ marginInlineEnd: 6, fontSize: 11 }}>
            {clockTime(agent.next_run)} · {relTime(agent.next_run)}
          </Tag>
        </Tooltip>
      )}
      {agent.kind === "agent" && (agent.prompt.trim() || agent.system?.trim()) && (
        <Tooltip title={<>Run its prompt now<div className="mono" style={{ fontSize: 11, opacity: 0.7 }}>{(agent.prompt.trim() || agent.system || "").split("\n")[0].slice(0, 80)}</div></>}>
          <Button type="text" icon={<SendOutlined />} loading={pending === "prompt"}
            onClick={() => act("prompt", () => api.prompt(agent.id), "Prompt queued")} />
        </Tooltip>
      )}
      {isJob ? (
        running ? (
          <Popconfirm title="Stop this job?" okText="Stop" okButtonProps={{ danger: true }} onConfirm={() => act("stop", () => api.stop(agent.id))}>
            <Tooltip title="Stop"><Button type="text" icon={<PauseCircleOutlined />} loading={pending === "stop"} /></Tooltip>
          </Popconfirm>
        ) : (
          <Tooltip title="Run the job">
            <Button type="text" icon={<PlayCircleOutlined style={{ color: C.idle }} />} loading={pending === "start"}
              onClick={() => act("start", () => api.start(agent.id))} />
          </Tooltip>
        )
      ) : headless ? (
        status === "busy" && (
          <Tooltip title="Cancel the current run">
            <Button type="text" icon={<StopOutlined />} loading={pending === "cancel"} onClick={() => act("cancel", () => api.cancel(agent.id))} />
          </Tooltip>
        )
      ) : running ? (
        <>
          <Tooltip title="Restart">
            <Button type="text" icon={<ReloadOutlined />} loading={pending === "restart"} onClick={() => act("restart", () => api.restart(agent.id))} />
          </Tooltip>
          <Popconfirm title="Stop this session?" description="The process and its shell are terminated." okText="Stop" okButtonProps={{ danger: true }}
            onConfirm={() => act("stop", () => api.stop(agent.id))}>
            <Tooltip title="Stop">
              <Button type="text" icon={<PauseCircleOutlined />} loading={pending === "stop"} />
            </Tooltip>
          </Popconfirm>
        </>
      ) : (
        <Tooltip title="Start">
          <Button type="text" icon={<PlayCircleOutlined style={{ color: C.idle }} />} loading={pending === "start"}
            onClick={() => act("start", () => api.start(agent.id))} />
        </Tooltip>
      )}
      <Tooltip title="Configure">
        <Button type="text" icon={<SettingOutlined />} onClick={onEdit} />
      </Tooltip>
    </Flex>
  );

  const warn = agent.last_run && /^(failed|skipped)/.test(agent.last_run.result) && Date.now() / 1000 - agent.last_run.at < 86400;

  return (
    <Card
      size="small"
      className={modal ? "agent-card agent-card-modal" : "agent-card"}
      title={title}
      extra={extra}
      style={{
        borderColor: `color-mix(in srgb, ${agent.color} ${status === "busy" ? 50 : 16}%, ${C.border})`,
        boxShadow: status === "busy" ? `0 0 0 1px ${agent.color}22, 0 10px 40px -12px ${agent.color}40` : undefined,
      }}
      styles={{
        header: { borderBottom: agent.collapsed && !warn ? "none" : undefined },
        body: { padding: 0, display: agent.collapsed && !warn ? "none" : "block" },
      }}
      onClick={(e) => {
        // Toggle when the header is clicked, but not its action buttons (or portal popups).
        const el = e.target as HTMLElement;
        if (!modal && el.closest(".ant-card-head") && !el.closest(".ant-card-extra")) onToggle();
      }}
    >
      {warn && (
        <Alert
          type="warning"
          banner
          showIcon
          style={{ fontSize: 12, padding: "4px 14px" }}
          title={<span className="mono" style={{ fontSize: 11.5 }}>{agent.last_run!.source} · {relTime(agent.last_run!.at)}: {agent.last_run!.result}</span>}
        />
      )}
      {tabs}
      {(() => {
        const content = (
          <>
      {panel && <div className="node-panel">{panel}</div>}
      {!agent.collapsed && (
        <div className="term-wrap" style={modal ? { flex: 1, minHeight: 0, height: "auto", resize: "none", display: panel ? "none" : undefined } : undefined}>
          {headless ? (
            <Transcript agent={agent} onChange={onChange} />
          ) : hasSession ? (
            <Terminal agentId={agent.id} accent={agent.color} sessionKey={started_at}
              multiline={agent.mode === "terminal" || agent.mode === "github_terminal"} />
          ) : (
            <div className="term-empty">
              <div>
                <div className="mono" style={{ color: "#c3c8d3", marginBottom: 6 }}>
                  <span style={{ color: agent.color }}>$</span> {agent.command || (agent.mode === "shell" ? "shell" : "claude")}
                </div>
                <Typography.Text type="secondary" style={{ fontSize: 12 }}>{isJob ? "Not run yet" : "Session not running"}</Typography.Text>
                <div style={{ marginTop: 16 }}>
                  <Button icon={<PlayCircleOutlined />} loading={pending === "start"} onClick={() => act("start", () => api.start(agent.id))}>
                    {isJob ? "Run job" : "Start session"}
                  </Button>
                </div>
              </div>
            </div>
          )}
        </div>
      )}
            {!panel && footer}
          </>
        );
        // Modal: one fixed-height body for every tab, so switching tabs never resizes the dialog.
        return modal ? <div className="node-body">{content}</div> : content;
      })()}
    </Card>
  );
}
