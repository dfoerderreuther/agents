import { useCallback, useEffect, useMemo, useState } from "react";
import { App, Avatar, Button, Dropdown, Empty, Flex, Layout, Menu, Popconfirm, Segmented, Tag, Tooltip, Typography, type MenuProps } from "antd";
import {
  AppstoreOutlined,
  ApartmentOutlined,
  BarsOutlined,
  CodeOutlined,
  CompressOutlined,
  ExpandOutlined,
  FolderAddOutlined,
  FolderOpenOutlined,
  InboxOutlined,
  MenuFoldOutlined,
  MenuUnfoldOutlined,
  KeyOutlined,
  LogoutOutlined,
  PauseCircleOutlined,
  PlayCircleOutlined,
  TeamOutlined,
  PlusOutlined,
  SettingOutlined,
} from "@ant-design/icons";
import { api, type Agent, type BoardGroup, type Project, type Trigger, type Usage } from "../lib/api";
import { signOut, type SessionUser } from "../lib/auth";
import ChangePasswordDialog from "./ChangePasswordDialog";
import UsersDialog from "./UsersDialog";
import SettingsDialog from "./SettingsDialog";
import FileBrowser from "./FileBrowser";
import { shortPath } from "../lib/format";
import { C } from "../theme";
import AgentCard from "./AgentCard";
import AgentDetailModal from "./AgentDetailModal";
import AgentDialog from "./AgentDialog";
import Board from "./Board";
import TriggerDialog from "./TriggerDialog";
import ProjectDialog from "./ProjectDialog";
import UsageWidget from "./UsageWidget";

interface Props {
  user: SessionUser;
}

/** "all" | "none" (agents without project) | project id. Mirrored in the URL hash. */
type View = string;

function readHash(): View {
  const h = decodeURIComponent(window.location.hash.slice(1));
  return h.startsWith("p/") ? h.slice(2) : h === "none" ? "none" : "all";
}

function stats(list: Agent[]) {
  return list.reduce(
    (acc, a) => {
      if (a.runtime.status === "busy") acc.busy++;
      if (a.runtime.status === "busy" || a.runtime.status === "idle") acc.running++;
      if (a.cron_enabled) acc.scheduled++;
      return acc;
    },
    { total: list.length, running: 0, busy: 0, scheduled: 0 },
  );
}

function SideLabel({ icon, name, count, busy, paused }: { icon: React.ReactNode; name: string; count: number; busy: number; paused?: boolean }) {
  return (
    <span className="side-label" style={paused ? { opacity: 0.6 } : undefined}>
      {icon}
      <span className="name">{name}</span>
      {paused && (
        <Tooltip title="Paused">
          <PauseCircleOutlined style={{ color: C.muted, fontSize: 12 }} />
        </Tooltip>
      )}
      {busy > 0 && (
        <Tooltip title={`${busy} working`}>
          <span className="status-dot pulse" style={{ background: C.busy, color: C.busy }} />
        </Tooltip>
      )}
      <span className="side-count">{count}</span>
    </span>
  );
}

export default function Dashboard({ user }: Props) {
  const [agents, setAgents] = useState<Agent[] | null>(null);
  const [projects, setProjects] = useState<Project[]>([]);
  const [triggers, setTriggers] = useState<Trigger[]>([]);
  const [groups, setGroups] = useState<BoardGroup[]>([]);
  const [mode, setModeState] = useState<"board" | "list">(() => (localStorage.getItem("agents.view") as "board" | "list") || "board");
  // ?agent=<id> (links in notifications) opens that agent's detail view.
  const [detailId, setDetailId] = useState<string | null>(() => new URLSearchParams(window.location.search).get("agent"));
  const [account, setAccount] = useState<"users" | "password" | "settings" | null>(null);
  const [filesOf, setFilesOf] = useState<Project | null>(null);

  useEffect(() => {
    const url = new URL(window.location.href);
    if (url.searchParams.has("agent")) {
      url.searchParams.delete("agent");
      window.history.replaceState(null, "", url.pathname + url.search + url.hash);
    }
  }, []);
  const [triggerEdit, setTriggerEdit] = useState<{ trigger?: Trigger; sourceId: string; targetId: string } | null>(null);
  const [usage, setUsage] = useState<Usage | null>(null);
  const [fsRoot, setFsRoot] = useState("");
  const [view, setViewState] = useState<View>(readHash);
  const [editing, setEditing] = useState<Agent | "new" | null>(null);
  const [editingProject, setEditingProject] = useState<Project | "new" | null>(null);
  const [offline, setOffline] = useState(false);
  const [siderCollapsed, setSiderCollapsedState] = useState(() => localStorage.getItem("agents.sider") === "collapsed");
  const setSiderCollapsed = (v: boolean) => {
    setSiderCollapsedState(v);
    localStorage.setItem("agents.sider", v ? "collapsed" : "open");
  };

  const setView = (v: View) => {
    window.location.hash = v === "all" ? "" : v === "none" ? "none" : `p/${v}`;
    setViewState(v);
  };

  useEffect(() => {
    const onHash = () => setViewState(readHash());
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, []);

  const refresh = useCallback(async () => {
    try {
      const [a, p, u, t, g] = await Promise.all([api.agents(), api.projects(), api.usage(), api.triggers(), api.groups()]);
      setGroups(g);
      setAgents(a);
      setProjects(p);
      setUsage(u);
      setTriggers(t);
      setOffline(false);
    } catch (e) {
      if ((e as { status?: number }).status === 401) window.location.reload();
      setOffline(true);
    }
  }, []);

  useEffect(() => {
    api.me().then((m) => setFsRoot(m.fs_root)).catch(() => {});
    refresh();
    const t = setInterval(refresh, 2000);
    return () => clearInterval(t);
  }, [refresh]);

  const projectById = useMemo(() => new Map(projects.map((p) => [p.id, p])), [projects]);
  const current = projectById.get(view);
  const effectiveView = view === "all" || view === "none" || current ? view : "all";

  const visible = useMemo(() => {
    if (!agents) return null;
    if (effectiveView === "all") return agents;
    if (effectiveView === "none") return agents.filter((a) => !a.project_id || !projectById.has(a.project_id));
    return agents.filter((a) => a.project_id === effectiveView);
  }, [agents, effectiveView, projectById]);

  const unassigned = agents?.filter((a) => !a.project_id || !projectById.has(a.project_id)) ?? [];
  const global = stats(agents ?? []);
  const local = stats(visible ?? []);
  const anyExpanded = visible?.some((a) => !a.collapsed);
  const firstRun = agents !== null && agents.length === 0 && projects.length === 0;
  const setMode = (m: "board" | "list") => {
    localStorage.setItem("agents.view", m);
    setModeState(m);
  };
  const { message } = App.useApp();
  async function setPaused(p: Project, paused: boolean) {
    try {
      await api.updateProject(p.id, { paused });
      message.success(paused ? `${p.name} paused` : `${p.name} active`);
      refresh();
    } catch (e) {
      message.error((e as Error).message);
    }
  }
  const agentById = useMemo(() => new Map((agents ?? []).map((a) => [a.id, a])), [agents]);
  const detail = detailId ? agentById.get(detailId) : undefined;

  async function setCollapsed(agent: Agent, collapsed: boolean) {
    setAgents((list) => list?.map((a) => (a.id === agent.id ? { ...a, collapsed } : a)) ?? null);
    await api.update(agent.id, { collapsed });
  }

  async function setAllCollapsed(collapsed: boolean) {
    if (!visible) return;
    const ids = new Set(visible.map((a) => a.id));
    setAgents((list) => list?.map((a) => (ids.has(a.id) ? { ...a, collapsed } : a)) ?? null);
    await Promise.all(visible.map((a) => api.update(a.id, { collapsed })));
  }

  const menuItems: MenuProps["items"] = [
    { key: "all", label: <SideLabel icon={<AppstoreOutlined />} name="All agents" count={global.total} busy={global.busy} /> },
    {
      type: "group",
      key: "projects",
      label: (
        <Flex justify="space-between" align="center">
          <span className="section-label">Projects</span>
          <Tooltip title="New project">
            <Button type="text" size="small" icon={<PlusOutlined />} onClick={() => setEditingProject("new")} />
          </Tooltip>
        </Flex>
      ),
      children: [
        ...projects.map((p) => {
          const s = stats(agents?.filter((a) => a.project_id === p.id) ?? []);
          return {
            key: p.id,
            label: <SideLabel icon={<span className="swatch" style={{ background: p.color }} />} name={p.name} count={s.total} busy={s.busy} paused={p.paused} />,
          };
        }),
        ...(unassigned.length
          ? [{ key: "none", label: <SideLabel icon={<InboxOutlined />} name="No project" count={unassigned.length} busy={stats(unassigned).busy} /> }]
          : []),
      ],
    },
  ];

  const initials = (user.username || user.name || user.email).slice(0, 2).toUpperCase();
  const isAdmin = user.role === "admin";

  return (
    <Layout style={{ minHeight: "100%", background: "transparent" }}>
      <Layout.Header className="app-header">
        <Flex align="center" gap={10}>
          <Tooltip title={siderCollapsed ? "Show sidebar" : "Hide sidebar"}>
            <Button
              type="text"
              icon={siderCollapsed ? <MenuUnfoldOutlined /> : <MenuFoldOutlined />}
              onClick={() => setSiderCollapsed(!siderCollapsed)}
            />
          </Tooltip>
          <div className="logo-mark"><CodeOutlined /></div>
          <span className="mono" style={{ fontSize: 16, fontWeight: 700, letterSpacing: "-0.02em" }}>agents</span>
        </Flex>
        {global.total > 0 && (
          <div className="stat-row" style={{ borderLeft: "1px solid #1b2029", paddingLeft: 18 }}>
            <span><b>{projects.length}</b> projects</span>
            <span><b>{global.total}</b> agents</span>
            <span><b style={{ color: C.idle }}>{global.running}</b> running</span>
            <span><b style={{ color: C.busy }}>{global.busy}</b> working</span>
          </div>
        )}
        {offline && <Tag color="error" variant="filled">backend unreachable</Tag>}
        <div style={{ flex: 1 }} />
        <UsageWidget usage={usage} />
        <Dropdown
          trigger={["click"]}
          menu={{
            items: [
              { key: "who", label: <div><div>{user.name}</div><Typography.Text type="secondary" style={{ fontSize: 12 }}>{user.username ?? user.email}{isAdmin ? " · admin" : ""}</Typography.Text></div>, disabled: true },
              { type: "divider" },
              ...(isAdmin
                ? [
                    { key: "settings", icon: <SettingOutlined />, label: "Settings", onClick: () => setAccount("settings") },
                    { key: "users", icon: <TeamOutlined />, label: "Users", onClick: () => setAccount("users") },
                  ]
                : []),
              { key: "password", icon: <KeyOutlined />, label: "Change password", onClick: () => setAccount("password") },
              { type: "divider" },
              { key: "out", icon: <LogoutOutlined />, label: "Sign out", onClick: () => signOut().then(() => window.location.reload()) },
            ],
          }}
        >
          <Avatar style={{ background: "#232936", color: C.text, cursor: "pointer", fontSize: 12, fontWeight: 600 }}>{initials}</Avatar>
        </Dropdown>
      </Layout.Header>

      <Layout style={{ background: "transparent" }}>
        <Layout.Sider
          width={260}
          breakpoint="lg"
          collapsedWidth={0}
          collapsed={siderCollapsed}
          onBreakpoint={(broken) => broken && setSiderCollapsedState(true)}
          trigger={null}
          className="sider"
          theme="dark"
        >
          <div style={{ padding: "14px 0" }}>
            <Menu
              mode="inline"
              selectedKeys={[effectiveView]}
              onClick={(e) => setView(e.key)}
              items={menuItems}
            />
            <div style={{ padding: "8px 16px" }}>
              <Button block type="dashed" icon={<FolderAddOutlined />} onClick={() => setEditingProject("new")}>
                New project
              </Button>
            </div>
          </div>
        </Layout.Sider>

        <Layout.Content style={{ padding: "26px 28px 40px", minWidth: 0 }}>
          {firstRun ? (
            <Empty
              style={{ marginTop: 100 }}
              image={<div className="logo-mark" style={{ width: 64, height: 64, fontSize: 30, margin: "0 auto" }}><CodeOutlined /></div>}
              description={
                <div style={{ maxWidth: 420, margin: "12px auto 0" }}>
                  <Typography.Title level={3} style={{ marginBottom: 6 }}>Start with a project</Typography.Title>
                  <Typography.Text type="secondary">
                    A project is a folder. Its agents are Claude sessions working in it, or in a subfolder.
                  </Typography.Text>
                </div>
              }
            >
              <Button type="primary" size="large" icon={<FolderAddOutlined />} onClick={() => setEditingProject("new")}>
                New project
              </Button>
            </Empty>
          ) : (
            visible && (
              <>
                <div className="page-head">
                  {current && (
                    <span className="agent-bar" style={{ height: 44, width: 6, marginTop: 4, background: current.color, boxShadow: `0 0 18px ${current.color}55` }} />
                  )}
                  <div style={{ flex: 1, minWidth: 260 }}>
                    <Flex align="center" gap={10}>
                      <Typography.Title level={3} style={{ margin: 0 }} ellipsis>
                        {current ? current.name : effectiveView === "none" ? "Agents without a project" : "All agents"}
                      </Typography.Title>
                      {current?.paused && <Tag icon={<PauseCircleOutlined />} variant="filled">paused</Tag>}
                    </Flex>
                    <div className="stat-row" style={{ marginTop: 6 }}>
                      {current && <span title={current.folder}>{shortPath(current.folder, fsRoot)}</span>}
                      <span><b>{local.total}</b> agents</span>
                      <span><b style={{ color: C.idle }}>{local.running}</b> running</span>
                      <span><b style={{ color: C.busy }}>{local.busy}</b> working</span>
                      <span><b>{local.scheduled}</b> scheduled</span>
                    </div>
                    {current?.description && (
                      <Typography.Paragraph type="secondary" style={{ marginTop: 10, marginBottom: 0, maxWidth: 820, whiteSpace: "pre-line" }}>
                        {current.description}
                      </Typography.Paragraph>
                    )}
                  </div>
                  <Flex gap={8} wrap>
                    <Segmented
                      value={mode}
                      onChange={(v) => setMode(v as "board" | "list")}
                      options={[
                        { value: "board", icon: <ApartmentOutlined />, label: "Board" },
                        { value: "list", icon: <BarsOutlined />, label: "List" },
                      ]}
                    />
                    {mode === "list" && visible.length > 1 && (
                      <Button icon={anyExpanded ? <CompressOutlined /> : <ExpandOutlined />} onClick={() => setAllCollapsed(!!anyExpanded)}>
                        {anyExpanded ? "Collapse all" : "Expand all"}
                      </Button>
                    )}
                    {current && (current.paused ? (
                      <Tooltip title="Schedules, triggers and autostart work again">
                        <Button icon={<PlayCircleOutlined style={{ color: C.idle }} />} onClick={() => setPaused(current, false)}>Activate</Button>
                      </Tooltip>
                    ) : (
                      <Popconfirm
                        title="Pause this project?"
                        description={<div style={{ maxWidth: 280 }}>Schedules, triggers and autostart stop for its agents. Running sessions keep running and you can still prompt them by hand.</div>}
                        okText="Pause"
                        onConfirm={() => setPaused(current, true)}
                      >
                        <Button icon={<PauseCircleOutlined />}>Pause</Button>
                      </Popconfirm>
                    ))}
                    {current && (
                      <Button icon={<FolderOpenOutlined />} onClick={() => setFilesOf(current)}>Files</Button>
                    )}
                    {current && (
                      <Button icon={<SettingOutlined />} onClick={() => setEditingProject(current)}>Project</Button>
                    )}
                    <Button type="primary" icon={<PlusOutlined />} onClick={() => setEditing("new")}>New agent</Button>
                  </Flex>
                </div>

                {visible.length === 0 ? (
                  <Empty
                    style={{ padding: "60px 0", border: "1px dashed #252b37", borderRadius: 12 }}
                    image={Empty.PRESENTED_IMAGE_SIMPLE}
                    description={
                      <>
                        <div>No agents {current ? "in this project" : ""} yet</div>
                        <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                          {current ? `Agents work in ${shortPath(current.folder, fsRoot)} or a subfolder of it.` : "Create a project first, then add agents to it."}
                        </Typography.Text>
                      </>
                    }
                  >
                    <Button icon={<PlusOutlined />} onClick={() => setEditing("new")}>New agent</Button>
                  </Empty>
                ) : mode === "board" ? (
                  <Board
                    agents={visible}
                    triggers={triggers}
                    groups={groups}
                    scope={effectiveView === "all" ? { kind: "all" } : effectiveView === "none" ? { kind: "none" } : { kind: "project", id: effectiveView }}
                    onChanged={refresh}
                    projectById={projectById}
                    fsRoot={fsRoot}
                    showProject={effectiveView === "all"}
                    onOpen={(a) => setDetailId(a.id)}
                    onConnect={(sourceId, targetId) => setTriggerEdit({ sourceId, targetId })}
                    onEditTrigger={(t) => setTriggerEdit({ trigger: t, sourceId: t.source_id, targetId: t.target_id })}
                  />
                ) : (
                  <div className="agent-grid">
                    {visible.map((a) => (
                      <AgentCard
                        key={a.id}
                        agent={a}
                        project={a.project_id ? projectById.get(a.project_id) : undefined}
                        showProject={effectiveView === "all"}
                        fsRoot={fsRoot}
                        onChange={refresh}
                        onEdit={() => setEditing(a)}
                        onToggle={() => setCollapsed(a, !a.collapsed)}
                      />
                    ))}
                  </div>
                )}
              </>
            )
          )}
        </Layout.Content>
      </Layout>

      {detail && (
        <AgentDetailModal
          agent={detail}
          agents={agents ?? []}
          triggers={triggers}
          project={detail.project_id ? projectById.get(detail.project_id) : undefined}
          fsRoot={fsRoot}
          onClose={() => setDetailId(null)}
          onChange={refresh}
          onEdit={() => setEditing(detail)}
          onEditTrigger={(t) => setTriggerEdit({ trigger: t, sourceId: t.source_id, targetId: t.target_id })}
        />
      )}
      {triggerEdit && agentById.get(triggerEdit.sourceId) && agentById.get(triggerEdit.targetId) && (
        <TriggerDialog
          trigger={triggerEdit.trigger}
          source={agentById.get(triggerEdit.sourceId)!}
          target={agentById.get(triggerEdit.targetId)!}
          onClose={() => setTriggerEdit(null)}
          onSaved={() => { setTriggerEdit(null); refresh(); }}
        />
      )}
      {editing && (
        <AgentDialog
          agent={editing === "new" ? undefined : editing}
          projects={projects}
          defaultProjectId={current?.id ?? (effectiveView === "all" ? projects[0]?.id : null)}
          fsRoot={fsRoot}
          onClose={() => setEditing(null)}
          onSaved={() => {
            // a deleted agent must not stay open in the detail modal
            if (editing !== "new" && detailId === editing.id) setDetailId(null);
            setEditing(null);
            refresh();
          }}
        />
      )}
      {editingProject && (
        <ProjectDialog
          project={editingProject === "new" ? undefined : editingProject}
          agentCount={editingProject === "new" ? 0 : (agents?.filter((a) => a.project_id === editingProject.id).length ?? 0)}
          fsRoot={fsRoot}
          onClose={() => setEditingProject(null)}
          onSaved={(p) => {
            setEditingProject(null);
            setView(p ? p.id : "all");
            refresh();
          }}
        />
      )}
      {account === "users" && <UsersDialog me={user} onClose={() => setAccount(null)} />}
      {account === "settings" && <SettingsDialog onClose={() => setAccount(null)} />}
      {filesOf && <FileBrowser project={filesOf} onClose={() => setFilesOf(null)} />}
      {account === "password" && <ChangePasswordDialog onClose={() => setAccount(null)} onDone={() => setAccount(null)} />}
    </Layout>
  );
}
