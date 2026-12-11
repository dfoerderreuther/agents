import { useCallback, useEffect, useMemo, useState } from "react";
import { App, Avatar, Badge, Button, Dropdown, Empty, Flex, Layout, Menu, Popconfirm, Segmented, Tabs, Tag, Tooltip, Typography, type MenuProps } from "antd";
import {
  BorderOutlined,
  CommentOutlined,
  AppstoreOutlined,
  ApartmentOutlined,
  BarsOutlined,
  CodeOutlined,
  CompressOutlined,
  ExpandOutlined,
  FolderAddOutlined,
  FolderOpenOutlined,
  ReadOutlined,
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
  ThunderboltFilled,
  HistoryOutlined,
  RobotOutlined,
  GithubOutlined,
  ApiOutlined,
  WarningOutlined,
} from "@ant-design/icons";
import { api, type Agent, type AssistantProvider, type BoardGroup, type Project, type Trigger, type Usage } from "../lib/api";
import { signOut, type SessionUser } from "../lib/auth";
import SettingsPage, { type SettingsSection } from "./SettingsPage";
import FileBrowser from "./FileBrowser";
import FileViewer from "./FileViewer";
import ProjectOverview from "./ProjectOverview";
import ToInboxDialog from "./ToInboxDialog";
import { shortPath } from "../lib/format";
import { C } from "../theme";
import AgentCard from "./AgentCard";
import AgentDetailModal from "./AgentDetailModal";
import AgentDialog from "./AgentDialog";
import Board from "./Board";
import TriggerDialog from "./TriggerDialog";
import InboxView from "./InboxView";
import AssistantPanel from "./AssistantPanel";
import ProjectHistory from "./ProjectHistory";
import type { TriggerInput } from "../lib/api";
import ProjectDialog from "./ProjectDialog";
import UsageWidget from "./UsageWidget";

interface Props {
  user: SessionUser;
  onUserChanged: () => void;
}

/** "all" | project id. Mirrored in the URL hash: #p/<id>[/inbox|/files]. */
type View = string;
/** agent-<id>: a Claude agent shown as its own tab (show_tab). */
type Tab = "readme" | "inbox" | "config" | "files" | "history" | "settings" | `agent-${string}`;

/** #settings/<section>: the settings page (null when not shown). */
function readSettings(): SettingsSection | null {
  const h = decodeURIComponent(window.location.hash.slice(1));
  return h === "settings" || h.startsWith("settings/") ? ((h.split("/")[1] || "profile") as SettingsSection) : null;
}

function readHash(): { view: View; tab: Tab } {
  const h = decodeURIComponent(window.location.hash.slice(1));
  if (!h.startsWith("p/")) return { view: "all", tab: "config" };
  const [id, tab] = h.slice(2).split("/");
  const known = tab === "readme" || tab === "inbox" || tab === "files" || tab === "history" || tab === "settings" || /^agent-[A-Za-z0-9_-]+$/.test(tab ?? "");
  return { view: id, tab: known ? (tab as Tab) : "config" };
}

function stats(list: Agent[]) {
  return list.reduce(
    (acc, a) => {
      if (a.runtime.status === "busy") acc.busy++;
      if (a.runtime.status === "busy" || a.runtime.status === "idle") acc.running++;
      return acc;
    },
    { total: list.length, running: 0, busy: 0 },
  );
}

function SideLabel({ icon, name, count, busy, paused, inbox }: { icon: React.ReactNode; name: string; count: number; busy: number; paused?: boolean; inbox?: number }) {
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
      {inbox ? (
        <Tooltip title={`${inbox} item${inbox === 1 ? "" : "s"} in the inbox`}>
          <Badge count={inbox} size="small" color="#c8f560" style={{ color: "#0b0d11", boxShadow: "none" }} />
        </Tooltip>
      ) : null}
      <span className="side-count">{count}</span>
    </span>
  );
}

export default function Dashboard({ user, onUserChanged }: Props) {
  // Collaborators only work in project inboxes (the backend enforces it; this hides the rest).
  const collab = user.role === "collaborator";
  const [settings, setSettings] = useState<SettingsSection | null>(readSettings);
  const [agents, setAgents] = useState<Agent[] | null>(null);
  const [projects, setProjects] = useState<Project[]>([]);
  const [triggers, setTriggers] = useState<Trigger[]>([]);
  const [groups, setGroups] = useState<BoardGroup[]>([]);
  const [groupRequest, setGroupRequest] = useState(0); // "New group": the board adds one at a free spot
  const [mode, setModeState] = useState<"board" | "list">(() => (localStorage.getItem("agents.view") as "board" | "list") || "board");
  // ?agent=<id> (links in notifications) opens that agent's detail view.
  const [detailId, setDetailId] = useState<string | null>(() => new URLSearchParams(window.location.search).get("agent"));

  useEffect(() => {
    // ?agent=<id> and ?inbox=<project id> come from notification links
    const url = new URL(window.location.href);
    const inbox = url.searchParams.get("inbox");
    if (inbox) url.hash = `p/${inbox}/inbox`;
    if (url.searchParams.has("agent") || inbox) {
      url.searchParams.delete("agent");
      url.searchParams.delete("inbox");
      window.history.replaceState(null, "", url.pathname + url.search + url.hash);
      if (inbox) {
        setViewState(inbox);
        setTabState("inbox");
      }
    }
  }, []);
  const [triggerEdit, setTriggerEdit] = useState<{ trigger?: Trigger; projectId: string; initial?: Partial<TriggerInput> } | null>(null);
  const [usage, setUsage] = useState<Usage | null>(null);
  const [fsRoot, setFsRoot] = useState("");
  const [view, setViewState] = useState<View>(() => readHash().view);
  const [tab, setTabState] = useState<Tab>(() => readHash().tab);
  const [editing, setEditing] = useState<Agent | "agent" | "github" | "shell" | "openrouter" | null>(null);
  // a new node started by dropping a connection on empty board: where it goes, what it connects to
  const [newFrom, setNewFrom] = useState<{ id: string; kind: "node" | "trigger"; at: { x: number; y: number } } | null>(null);
  const [connectMenu, setConnectMenu] = useState<{ id: string; kind: "node" | "trigger"; at: { x: number; y: number }; screen: { x: number; y: number } } | null>(null);
  const [toInboxEdit, setToInboxEdit] = useState<{ trigger?: Trigger; projectId: string; initial?: { source_id?: string; board_x?: number; board_y?: number } } | null>(null);
  const openTrigger = (t: Trigger) =>
    t.to_inbox ? setToInboxEdit({ trigger: t, projectId: t.project_id }) : setTriggerEdit({ trigger: t, projectId: t.project_id });
  // which kinds of agent can be created here (claude login on the server, OpenRouter key)
  const [providers, setProviders] = useState({ claude: true, github: true, openrouter: false });
  const [assistantProvider, setAssistantProvider] = useState<AssistantProvider>("claude");
  const loadProviders = () => api.me().then((m) => {
    setProviders(m.providers);
    setAssistantProvider(m.assistant_provider);
  }).catch(() => {});
  const [editingProject, setEditingProject] = useState<Project | "new" | null>(null);
  const [offline, setOffline] = useState(false);
  const [siderCollapsed, setSiderCollapsedState] = useState(() => localStorage.getItem("agents.sider") === "collapsed");
  const setSiderCollapsed = (v: boolean) => {
    setSiderCollapsedState(v);
    localStorage.setItem("agents.sider", v ? "collapsed" : "open");
  };

  const setView = (v: View, t: Tab = "config") => {
    window.location.hash = v === "all" ? "" : `p/${v}${t === "config" ? "" : `/${t}`}`;
    setViewState(v);
    setTabState(t);
    setSettings(null);
  };
  const openSettings = (s: SettingsSection) => {
    window.location.hash = `settings/${s}`;
    setSettings(s);
  };

  useEffect(() => {
    const onHash = () => {
      const s = readSettings();
      setSettings(s);
      if (s) return; // the project view underneath stays as it was
      const h = readHash();
      setViewState(h.view);
      setTabState(h.tab);
    };
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, []);

  const refresh = useCallback(async () => {
    try {
      if (collab) {
        setProjects(await api.projects());
        setAgents([]);
        setOffline(false);
        return;
      }
      const [a, p, u, t, g, m] = await Promise.all([api.agents(), api.projects(), api.usage(), api.triggers(), api.groups(), api.me()]);
      setProviders(m.providers);
      setAssistantProvider(m.assistant_provider);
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
  }, [collab]);

  useEffect(() => {
    api.me().then((m) => {
      setFsRoot(m.fs_root);
      setProviders(m.providers);
      setAssistantProvider(m.assistant_provider);
    }).catch(() => {});
    refresh();
    const t = setInterval(refresh, 2000);
    return () => clearInterval(t);
  }, [refresh]);

  const projectById = useMemo(() => new Map(projects.map((p) => [p.id, p])), [projects]);
  const current = projectById.get(view);
  const effectiveView = view === "all" || current ? view : "all";

  const visible = useMemo(() => {
    if (!agents) return null;
    if (effectiveView === "all") return agents;
    return agents.filter((a) => a.project_id === effectiveView);
  }, [agents, effectiveView]);
  const visibleTriggers = triggers.filter((t) => effectiveView === "all" || t.project_id === effectiveView);
  const scheduledCount = visibleTriggers.filter((t) => t.when === "schedule" && t.enabled).length;
  const targetProject = current ?? projects[0];
  const global = stats(agents ?? []);
  const local = stats(visible ?? []);
  const anyExpanded = visible?.some((a) => !a.collapsed);
  const firstRun = agents !== null && agents.length === 0 && projects.length === 0;
  // Claude agents pinned as project tabs (input points, e.g. an interviewer)
  const tabAgents = current && !collab
    ? (visible ?? []).filter((a) => a.show_tab && a.kind !== "shell" && a.mode !== "openrouter" && a.mode !== "shell")
    : [];
  const tabAgent = tab.startsWith("agent-") ? tabAgents.find((a) => `agent-${a.id}` === tab) ?? null : null;
  // collaborators: a project (never "all") and only its inbox; an agent tab that is gone shows Configuration
  const shownTab: Tab = collab ? "inbox" : tab.startsWith("agent-") && !tabAgent && agents ? "config" : tab;
  useEffect(() => {
    if (collab && !settings && effectiveView === "all" && projects.length) setView(projects[0].id, "inbox");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [collab, settings, effectiveView, projects.length]);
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

  const newNode = (size?: "small") =>
    targetProject && (
      <Dropdown
        trigger={["click"]}
        onOpenChange={(open) => open && loadProviders()}
        menu={{
          items: [
            { key: "agent", icon: <RobotOutlined />, label: "Claude agent", extra: providers.claude ? "terminal or headless" : "disabled or not signed in",
              disabled: !providers.claude, onClick: () => setEditing("agent") },
            { key: "github", icon: <GithubOutlined />, label: "GitHub Copilot agent", extra: providers.github ? "terminal or headless" : "disabled in Settings",
              disabled: !providers.github, onClick: () => setEditing("github") },
            { key: "openrouter", icon: <ApiOutlined />, label: "OpenRouter agent", extra: providers.openrouter ? "text, image or video" : "needs an API key (Settings)",
              disabled: !providers.openrouter, onClick: () => setEditing("openrouter") },
            { key: "shell", icon: <CodeOutlined />, label: "Shell", extra: "service or job", onClick: () => setEditing("shell") },
            { key: "trigger", icon: <ThunderboltFilled />, label: "Trigger", extra: "after, schedule, watch, inbox",
              onClick: () => setTriggerEdit({ projectId: targetProject.id }) },
            { key: "to_inbox", icon: <InboxOutlined />, label: "To inbox", extra: "a node's documents for review",
              onClick: () => setToInboxEdit({ projectId: targetProject.id }) },
          ],
        }}
      >
        <Button type="primary" size={size} icon={<PlusOutlined />}>New node</Button>
      </Dropdown>
    );

  // Configuration content: empty state, board or list (the assistant panel sits next to it)
  const shownNodes = visible ?? [];
  const configView = shownNodes.length === 0 && visibleTriggers.length === 0 ? (
    <Empty
      style={{ padding: "60px 0", border: "1px dashed #252b37", borderRadius: 12 }}
      image={Empty.PRESENTED_IMAGE_SIMPLE}
      description={
        <>
          <div>No nodes {current ? "in this project" : ""} yet</div>
          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
            {current ? `Nodes work in ${shortPath(current.folder, fsRoot)} or a subfolder of it.` : "Create a project first, then add nodes to it."}
          </Typography.Text>
        </>
      }
    >
      {newNode()}
    </Empty>
  ) : mode === "board" || !current ? (
    <Board
      agents={shownNodes}
      triggers={triggers}
      groups={groups}
      scope={effectiveView === "all" ? { kind: "all" } : { kind: "project", id: effectiveView }}
      onChanged={refresh}
      groupRequest={groupRequest}
      onGroupRequestDone={() => setGroupRequest(0)}
      projectById={projectById}
      fsRoot={fsRoot}
      showProject={effectiveView === "all"}
      onOpen={(a) => setDetailId(a.id)}
      onOpenTrigger={openTrigger}
      onConnectToEmpty={(id, kind, at, screen) => setConnectMenu({ id, kind, at, screen })}
      onConnect={(sourceId, targetId, at) => {
        const src = agentById.get(sourceId);
        if (src) setTriggerEdit({ projectId: src.project_id, initial: { when: "after", source_id: sourceId, target_ids: [targetId], board_x: at.x, board_y: at.y } });
      }}
    />
  ) : (
    <div className="agent-grid">
      {shownNodes.map((a) => (
        <AgentCard
          key={a.id}
          agent={a}
          project={projectById.get(a.project_id)}
          showProject={false}
          fsRoot={fsRoot}
          onChange={refresh}
          onEdit={() => setEditing(a)}
          onToggle={() => setCollapsed(a, !a.collapsed)}
        />
      ))}
    </div>
  );

  const menuItems: MenuProps["items"] = [
    ...(collab ? [] : [{ key: "all", label: <SideLabel icon={<AppstoreOutlined />} name="All projects" count={global.total} busy={global.busy} /> }]),
    {
      type: "group",
      key: "projects",
      label: (
        <Flex justify="space-between" align="center">
          <span className="section-label">Projects</span>
          {!collab && (
            <Tooltip title="New project">
              <Button type="text" size="small" icon={<PlusOutlined />} onClick={() => setEditingProject("new")} />
            </Tooltip>
          )}
        </Flex>
      ),
      children: [
        ...projects.map((p) => {
          const s = stats(agents?.filter((a) => a.project_id === p.id) ?? []);
          return {
            key: p.id,
            label: (
              <SideLabel
                icon={p.error ? <WarningOutlined style={{ color: C.busy }} /> : <span className="swatch" style={{ background: p.color }} />}
                name={p.name}
                count={s.total}
                busy={s.busy}
                paused={p.paused}
                inbox={p.inbox_count}
              />
            ),
          };
        }),
      ],
    },
  ];

  const initials = (user.username || user.name || user.email).slice(0, 2).toUpperCase();
  const isAdmin = user.role === "admin";

  return (
    <Layout style={{ minHeight: "100%", background: "transparent" }}>
      <Layout.Header className="app-header">
        <Flex align="center" gap={10}>
          {!settings && (
            <Tooltip title={siderCollapsed ? "Show sidebar" : "Hide sidebar"}>
              <Button
                type="text"
                icon={siderCollapsed ? <MenuUnfoldOutlined /> : <MenuFoldOutlined />}
                onClick={() => setSiderCollapsed(!siderCollapsed)}
              />
            </Tooltip>
          )}
          <div className="logo-mark"><CodeOutlined /></div>
          <span className="mono" style={{ fontSize: 16, fontWeight: 700, letterSpacing: "-0.02em" }}>agents</span>
        </Flex>
        {global.total > 0 && !collab && (
          <div className="stat-row" style={{ borderLeft: "1px solid #1b2029", paddingLeft: 18 }}>
            <span><b>{projects.length}</b> projects</span>
            <span><b>{global.total}</b> nodes</span>
            <span><b style={{ color: C.idle }}>{global.running}</b> running</span>
            <span><b style={{ color: C.busy }}>{global.busy}</b> working</span>
          </div>
        )}
        {offline && <Tag color="error" variant="filled">backend unreachable</Tag>}
        <div style={{ flex: 1 }} />
        {!collab && <UsageWidget usage={usage} />}
        <Dropdown
          trigger={["click"]}
          menu={{
            items: [
              { key: "who", label: <div><div>{user.name}</div><Typography.Text type="secondary" style={{ fontSize: 12 }}>{user.username ?? user.email}{isAdmin ? " · admin" : ""}</Typography.Text></div>, disabled: true },
              { type: "divider" },
              ...(isAdmin
                ? [
                    { key: "users", icon: <TeamOutlined />, label: "Users", onClick: () => openSettings("users") },
                  ]
                : []),
              { key: "settings", icon: <SettingOutlined />, label: "Settings", onClick: () => openSettings(isAdmin ? "notifications" : "profile") },
              { key: "password", icon: <KeyOutlined />, label: "Change password", onClick: () => openSettings("password") },
              { type: "divider" },
              { key: "out", icon: <LogoutOutlined />, label: "Sign out", onClick: () => signOut().then(() => window.location.reload()) },
            ],
          }}
        >
          <Avatar style={{ background: "#232936", color: C.text, cursor: "pointer", fontSize: 12, fontWeight: 600 }}>{initials}</Avatar>
        </Dropdown>
      </Layout.Header>

      {settings ? (
        <SettingsPage
          section={settings}
          user={user}
          onSection={openSettings}
          onBack={() => setView(view, tab)}
          onUserChanged={onUserChanged}
        />
      ) : (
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
            {!collab && (
              <div style={{ padding: "8px 16px" }}>
                <Button block type="dashed" icon={<FolderAddOutlined />} onClick={() => setEditingProject("new")}>
                  New project
                </Button>
              </div>
            )}
          </div>
        </Layout.Sider>

        <Layout.Content className="main-content">
          {firstRun && !collab ? (
            <Empty
              style={{ marginTop: 100 }}
              image={<div className="logo-mark" style={{ width: 64, height: 64, fontSize: 30, margin: "0 auto" }}><CodeOutlined /></div>}
              description={
                <div style={{ maxWidth: 420, margin: "12px auto 0" }}>
                  <Typography.Title level={3} style={{ marginBottom: 6 }}>Start with a project</Typography.Title>
                  <Typography.Text type="secondary">
                    A project is a folder. Its nodes (Claude agents, shells, triggers) work in it; their configuration lives in its <code>.agentsproject</code> folder.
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
                        {current ? current.name : "All projects"}
                      </Typography.Title>
                      {current?.paused && <Tag icon={<PauseCircleOutlined />} variant="filled">paused</Tag>}
                    </Flex>
                    {!collab && <div className="stat-row" style={{ marginTop: 6 }}>
                      {current && <span title={current.folder}>{shortPath(current.folder, fsRoot)}</span>}
                      {!current && <span><b>{projects.length}</b> projects</span>}
                      <span><b>{local.total}</b> nodes</span>
                      <span><b>{visibleTriggers.length}</b> triggers</span>
                      <span><b style={{ color: C.idle }}>{local.running}</b> running</span>
                      <span><b style={{ color: C.busy }}>{local.busy}</b> working</span>
                      <span><b>{scheduledCount}</b> scheduled</span>
                    </div>}
                    {current?.description && (
                      <Typography.Paragraph type="secondary" style={{ marginTop: 10, marginBottom: 0, maxWidth: 820, whiteSpace: "pre-line" }}>
                        {current.description}
                      </Typography.Paragraph>
                    )}
                  </div>
                  {!collab && <Flex gap={8} wrap>
                    {current && (current.paused ? (
                      <Tooltip title="Restore schedules and triggers; start nodes with Start automatically enabled">
                        <Button icon={<PlayCircleOutlined style={{ color: C.idle }} />} onClick={() => setPaused(current, false)}>Resume</Button>
                      </Tooltip>
                    ) : (
                      <Popconfirm
                        title="Pause this project?"
                        description={<div style={{ maxWidth: 320 }}>Stops running agents and shells, including the project shell. Shell shutdown commands run first; remaining managed processes are then terminated. Schedules and triggers stay off until you resume. You can still start nodes manually.</div>}
                        okText="Pause"
                        onConfirm={() => setPaused(current, true)}
                      >
                        <Button icon={<PauseCircleOutlined />}>Pause</Button>
                      </Popconfirm>
                    ))}
                    {!current && (
                      <Button type="primary" icon={<PlusOutlined />} onClick={() => setEditingProject("new")}>New project</Button>
                    )}
                  </Flex>}
                </div>

                {current?.error && (
                  <Tag color="warning" icon={<WarningOutlined />} style={{ marginBottom: 12, whiteSpace: "normal" }}>
                    Configuration problem: {current.error}
                  </Tag>
                )}

                {current && (
                  <Tabs
                    className="project-tabs"
                    activeKey={shownTab}
                    onChange={(k) => setView(current.id, k as Tab)}
                    items={[
                      ...(collab ? [] : [{ key: "readme", label: <span><ReadOutlined /> Readme</span> }]),
                      { key: "inbox", label: <span><InboxOutlined /> Inbox {current.inbox_count ? <Badge count={current.inbox_count} size="small" color="#c8f560" style={{ color: "#0b0d11", boxShadow: "none", marginLeft: 4 }} /> : null}</span> },
                      ...tabAgents.map((a) => ({
                        key: `agent-${a.id}`,
                        label: (
                          <span className="agent-tab-label">
                            <CommentOutlined style={{ color: a.color }} /> {a.name}
                            {a.runtime.status === "busy" && <span className="agent-tab-dot" style={{ background: a.color }} />}
                          </span>
                        ),
                      })),
                      ...(collab ? [] : [
                        { key: "config", label: <span><ApartmentOutlined /> Configuration</span> },
                        { key: "files", label: <span><FolderOpenOutlined /> Files</span> },
                        { key: "history", label: <span><HistoryOutlined /> History</span> },
                        { key: "settings", label: <span><SettingOutlined /> Settings</span> },
                      ]),
                    ]}
                    tabBarExtraContent={shownTab === "config" ? (
                      <Flex gap={8}>
                        {mode === "list" && visible.length > 1 && (
                          <Button size="small" icon={anyExpanded ? <CompressOutlined /> : <ExpandOutlined />} onClick={() => setAllCollapsed(!!anyExpanded)}>
                            {anyExpanded ? "Collapse all" : "Expand all"}
                          </Button>
                        )}
                        <Segmented
                          size="small"
                          value={mode}
                          onChange={(v) => setMode(v as "board" | "list")}
                          options={[
                            { value: "board", icon: <ApartmentOutlined />, label: "Board" },
                            { value: "list", icon: <BarsOutlined />, label: "List" },
                          ]}
                        />
                        {current && (
                          <Tooltip title={shownNodes.length === 0 && visibleTriggers.length === 0 ? "Add a node first" : "A frame to put nodes in; it can be collapsed"}>
                            <Button
                              size="small"
                              className="btn-soft-primary"
                              icon={<BorderOutlined />}
                              disabled={shownNodes.length === 0 && visibleTriggers.length === 0}
                              onClick={() => {
                                if (mode !== "board") setMode("board");
                                setGroupRequest((n) => n + 1);
                              }}
                            >
                              New group
                            </Button>
                          </Tooltip>
                        )}
                        {newNode("small")}
                      </Flex>
                    ) : null}
                  />
                )}

                <div className={`tab-body ${!current && mode === "list" ? "tab-body-scroll" : ""}`}>
                {collab && !current ? (
                  <Empty style={{ padding: 60 }} description={projects.length ? "Pick a project on the left to see its inbox." : "No projects yet."} />
                ) : current && tabAgent && shownTab === tab ? (
                  <div className="agent-tab-view" key={tabAgent.id}>
                    <AgentCard
                      variant="modal"
                      agent={tabAgent}
                      project={current}
                      fsRoot={fsRoot}
                      onChange={refresh}
                      onEdit={() => setDetailId(tabAgent.id)}
                      onToggle={() => {}}
                    />
                  </div>
                ) : current && shownTab === "inbox" ? (
                  <InboxView project={current} onChanged={refresh} onConfigure={collab ? undefined : () => setView(current.id, "settings")}
                    onOpenNode={collab ? undefined : (id) => { const t = triggers.find((x) => x.id === id); if (t) openTrigger(t); }} />
                ) : current && shownTab === "settings" ? (
                  <ProjectDialog
                    key={current.id}
                    inline
                    project={current}
                    fsRoot={fsRoot}
                    onClose={() => setView(current.id)}
                    onSaved={(p) => {
                      if (p) message.success("Project saved");
                      else setView("all"); // removed from the app
                      refresh();
                    }}
                  />
                ) : current && shownTab === "readme" ? (
                  <FileViewer key={current.id} project={current.id} path="README.md" ensureReadme onDirty={() => {}} />
                ) : current && tab === "files" ? (
                  <FileBrowser key={current.id} project={current} />
                ) : current && tab === "history" ? (
                  <ProjectHistory projectId={current.id} agents={visible} triggers={visibleTriggers} />
                ) : current ? (
                  <div className="config-split">
                    <div className={`config-main ${mode === "list" ? "config-main-scroll" : ""}`}>{configView}</div>
                    <AssistantPanel key={`${current.id}-${assistantProvider}`} project={current} provider={assistantProvider}
                      available={providers[assistantProvider]} onChanged={refresh} />
                  </div>
                ) : (
                  <ProjectOverview projects={projects} agents={agents ?? []} triggers={triggers} fsRoot={fsRoot} onOpen={(id, t) => setView(id, t)} />
                )}
                </div>
              </>
            )
          )}
        </Layout.Content>
      </Layout>
      )}

      {detail && (
        <AgentDetailModal
          agent={detail}
          agents={agents ?? []}
          triggers={triggers}
          project={projectById.get(detail.project_id)}
          fsRoot={fsRoot}
          projects={projects}
          onClose={() => setDetailId(null)}
          onChange={refresh}
          onEditTrigger={openTrigger}
        />
      )}
      {triggerEdit && (
        <TriggerDialog
          key={triggerEdit.trigger?.id ?? "new"}
          trigger={triggerEdit.trigger ? (triggers.find((t) => t.id === triggerEdit.trigger!.id) ?? triggerEdit.trigger) : undefined}
          projectId={triggerEdit.projectId}
          nodes={(agents ?? []).filter((a) => a.project_id === triggerEdit.projectId)}
          initial={triggerEdit.initial}
          onClose={() => setTriggerEdit(null)}
          onSaved={() => { setTriggerEdit(null); refresh(); }}
        />
      )}
      {editing && targetProject && (
        <AgentDialog
          agent={typeof editing === "string" ? undefined : editing}
          kind={typeof editing === "string" ? editing : undefined}
          projects={projects}
          defaultProjectId={targetProject.id}
          fsRoot={fsRoot}
          position={newFrom?.at}
          onClose={() => {
            setEditing(null);
            setNewFrom(null);
          }}
          onSaved={async (created) => {
            // a deleted node must not stay open in the detail modal
            if (typeof editing !== "string" && detailId === editing.id) setDetailId(null);
            setEditing(null);
            const from = newFrom;
            setNewFrom(null);
            if (created && from) {
              if (from.kind === "trigger") {
                // dragged out of a trigger: the new node is one more target
                const t = triggers.find((x) => x.id === from.id);
                if (t) await api.updateTrigger(t.id, { target_ids: [...t.target_ids, created.id] }).catch((e) => message.error((e as Error).message));
              } else {
                // dragged out of a node: offer the "after" trigger between them, as when connecting two nodes
                const src = agentById.get(from.id);
                const sx = src?.board_x ?? from.at.x - 300;
                const sy = src?.board_y ?? from.at.y;
                setTriggerEdit({
                  projectId: created.project_id,
                  initial: { when: "after", source_id: from.id, target_ids: [created.id], board_x: Math.round((sx + from.at.x) / 2), board_y: Math.round((sy + from.at.y) / 2) + 10 },
                });
              }
            }
            refresh();
          }}
        />
      )}
      {toInboxEdit && (
        <ToInboxDialog
          key={toInboxEdit.trigger?.id ?? "new"}
          trigger={toInboxEdit.trigger ? (triggers.find((t) => t.id === toInboxEdit.trigger!.id) ?? toInboxEdit.trigger) : undefined}
          projectId={toInboxEdit.projectId}
          nodes={(agents ?? []).filter((a) => a.project_id === toInboxEdit.projectId)}
          initial={toInboxEdit.initial}
          onClose={() => setToInboxEdit(null)}
          onSaved={() => { setToInboxEdit(null); refresh(); }}
        />
      )}
      {connectMenu && (
        <Dropdown
          open
          trigger={["click"]}
          onOpenChange={(open) => !open && setConnectMenu(null)}
          menu={{
            items: [
              ...(connectMenu.kind === "node"
                ? [{ key: "to_inbox", icon: <InboxOutlined />, label: "To inbox", extra: "its documents for review" }, { type: "divider" as const }]
                : []),
              { key: "agent", icon: <RobotOutlined />, label: "Claude agent", disabled: !providers.claude },
              { key: "github", icon: <GithubOutlined />, label: "GitHub Copilot agent", disabled: !providers.github },
              { key: "openrouter", icon: <ApiOutlined />, label: "OpenRouter agent", disabled: !providers.openrouter },
              { key: "shell", icon: <CodeOutlined />, label: "Shell" },
            ],
            onClick: ({ key }) => {
              const m = connectMenu;
              setConnectMenu(null);
              if (key === "to_inbox") {
                const src = agentById.get(m.id);
                if (src) setToInboxEdit({ projectId: src.project_id, initial: { source_id: m.id, board_x: m.at.x, board_y: m.at.y } });
                return;
              }
              setNewFrom({ id: m.id, kind: m.kind, at: m.at });
              setEditing(key as "agent" | "github" | "openrouter" | "shell");
            },
          }}
        >
          <div className="connect-menu-anchor" style={{ left: connectMenu.screen.x, top: connectMenu.screen.y }} />
        </Dropdown>
      )}
      {editingProject && (
        <ProjectDialog
          project={editingProject === "new" ? undefined : editingProject}
          fsRoot={fsRoot}
          onClose={() => setEditingProject(null)}
          onSaved={(p) => {
            setEditingProject(null);
            setView(p ? p.id : "all");
            refresh();
          }}
        />
      )}
    </Layout>
  );
}
