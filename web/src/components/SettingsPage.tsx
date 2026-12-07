import { useEffect, useState } from "react";
import { Alert, App, Button, Descriptions, Flex, Form, Input, InputNumber, Popconfirm, Select, Spin, Switch, Tag, Typography } from "antd";
import {
  ArrowLeftOutlined,
  BellOutlined,
  CheckCircleFilled,
  CloseCircleFilled,
  KeyOutlined,
  LockOutlined,
  QuestionCircleFilled,
  ReloadOutlined,
  MessageOutlined,
  RobotOutlined,
  SendOutlined,
  TeamOutlined,
  UserOutlined,
} from "@ant-design/icons";
import { api, type AgentSettings, type Settings, type SettingsInput } from "../lib/api";
import { authClient, type SessionUser } from "../lib/auth";
import { relTime } from "../lib/format";
import { C, MONO } from "../theme";
import ApiKeysCard from "./ApiKeysCard";
import { PasswordForm } from "./ChangePasswordDialog";
import UsersSection from "./UsersSection";

export type SettingsSection = "profile" | "password" | "notifications" | "apikeys" | "assistant" | "agents" | "claude" | "users";

const NAV: { group: string; admin: boolean; items: { key: SettingsSection; label: string; icon: React.ReactNode }[] }[] = [
  {
    group: "Your account",
    admin: false,
    items: [
      { key: "profile", label: "Profile", icon: <UserOutlined /> },
      { key: "password", label: "Password and sessions", icon: <LockOutlined /> },
    ],
  },
  {
    group: "Administration",
    admin: true,
    items: [
      { key: "notifications", label: "Notifications", icon: <BellOutlined /> },
      { key: "apikeys", label: "API keys", icon: <KeyOutlined /> },
      { key: "assistant", label: "Assistant", icon: <MessageOutlined /> },
      { key: "agents", label: "Agents", icon: <RobotOutlined /> },
      { key: "claude", label: "Claude login", icon: <RobotOutlined /> },
      { key: "users", label: "Users", icon: <TeamOutlined /> },
    ],
  },
];

const TITLES: Record<SettingsSection, { title: string; text: React.ReactNode }> = {
  profile: { title: "Profile", text: "Your account on this console." },
  password: { title: "Password and sessions", text: "Changing the password signs you out everywhere else." },
  notifications: {
    title: "Notifications",
    text: <>Push messages via <a href="https://ntfy.sh" target="_blank" rel="noreferrer">ntfy</a>. Only names and links are sent, never prompts or output.</>,
  },
  apikeys: { title: "API keys", text: "Keys for external model providers, used by the whole program." },
  claude: { title: "Claude login", text: "The claude CLI login all agents on this machine use." },
  assistant: { title: "Assistant", text: "The chat next to each project's board that answers questions and sets up nodes, triggers and groups." },
  agents: { title: "Agents", text: "Enable CLI agent providers for this machine." },
  users: { title: "Users", text: "Only admins can add accounts. There is no public sign-up." },
};

const PRIORITIES = [
  { value: 1, label: "Min" },
  { value: 2, label: "Low" },
  { value: 3, label: "Default" },
  { value: 4, label: "High" },
  { value: 5, label: "Urgent" },
];

interface Props {
  section: SettingsSection;
  user: SessionUser;
  onSection: (s: SettingsSection) => void;
  onBack: () => void;
  onUserChanged: () => void;
}

/** Full-page settings, GitHub style: sections listed on the left, one section on the right. */
export default function SettingsPage({ section, user, onSection, onBack, onUserChanged }: Props) {
  const isAdmin = user.role === "admin";
  const groups = NAV.filter((g) => !g.admin || isAdmin);
  const current = groups.some((g) => g.items.some((i) => i.key === section)) ? section : "profile";
  const [data, setData] = useState<Settings | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (isAdmin) api.settings().then(setData).catch((e) => setError((e as Error).message));
  }, [isAdmin]);

  const needsData = ["notifications", "apikeys", "assistant", "agents", "claude"].includes(current);

  return (
    <div className="settings-page">
      <nav className="settings-nav">
        <Button type="text" icon={<ArrowLeftOutlined />} onClick={onBack} style={{ marginBottom: 14 }}>Back to projects</Button>
        {groups.map((g) => (
          <div key={g.group} className="settings-group">
            <div className="settings-group-title">{g.group}</div>
            {g.items.map((i) => (
              <button key={i.key} type="button" className={`settings-link ${current === i.key ? "active" : ""}`} onClick={() => onSection(i.key)}>
                {i.icon}
                <span>{i.label}</span>
              </button>
            ))}
          </div>
        ))}
      </nav>
      <main className="settings-main">
        <div className="settings-head">
          <Typography.Title level={3} style={{ margin: 0 }}>{TITLES[current].title}</Typography.Title>
          <Typography.Text type="secondary">{TITLES[current].text}</Typography.Text>
        </div>
        {needsData && !data ? (
          error ? <Alert type="error" showIcon title={error} /> : <Flex justify="center" style={{ padding: 40 }}><Spin /></Flex>
        ) : current === "profile" ? (
          <ProfileSection user={user} onChanged={onUserChanged} />
        ) : current === "password" ? (
          <PasswordSection />
        ) : current === "notifications" ? (
          <NotificationsSection data={data!} onData={setData} />
        ) : current === "apikeys" ? (
          <>
            <SubHead title="OpenRouter" />
            <ApiKeysCard keys={data!.openrouter_keys} onChange={(openrouter_keys) => setData((d) => (d ? { ...d, openrouter_keys } : d))} />
          </>
        ) : current === "assistant" ? (
          <AssistantSection data={data!} onData={setData} />
        ) : current === "agents" ? (
          <AgentsSection data={data!} onData={setData} />
        ) : current === "claude" ? (
          <ClaudeSection data={data!} onData={setData} />
        ) : (
          <UsersSection me={user} />
        )}
      </main>
    </div>
  );
}

function SubHead({ title, extra }: { title: string; extra?: React.ReactNode }) {
  return (
    <Flex align="center" justify="space-between" className="settings-subhead">
      <Typography.Text strong>{title}</Typography.Text>
      {extra}
    </Flex>
  );
}

// ---- Your account ----------------------------------------------------------------------------

function ProfileSection({ user, onChanged }: { user: SessionUser; onChanged: () => void }) {
  const { message } = App.useApp();
  const [name, setName] = useState(user.name);
  const [busy, setBusy] = useState(false);

  async function save() {
    if (!name.trim()) return message.error("Enter a display name");
    setBusy(true);
    const res = await authClient.updateUser({ name: name.trim() });
    setBusy(false);
    if (res.error) return message.error(res.error.message ?? "Could not save");
    message.success("Profile saved");
    onChanged();
  }

  return (
    <div style={{ maxWidth: 520 }}>
      <Form layout="vertical" requiredMark={false}>
        <Form.Item label="Display name">
          <Input value={name} maxLength={60} onChange={(e) => setName(e.target.value)} onPressEnter={save} />
        </Form.Item>
      </Form>
      <Descriptions
        column={1}
        size="small"
        style={{ marginBottom: 20 }}
        styles={{ label: { width: 130, color: C.muted } }}
        items={[
          { key: "u", label: "Username", children: <code>{user.username ?? user.email}</code> },
          {
            key: "r",
            label: "Role",
            children: user.role === "admin" ? <Tag color="gold">admin</Tag> : user.role === "collaborator" ? <Tag color="blue">collaborator · inbox only</Tag> : <Tag>user</Tag>,
          },
        ]}
      />
      <Button type="primary" loading={busy} disabled={name.trim() === user.name} onClick={save}>Save profile</Button>
    </div>
  );
}

function PasswordSection() {
  const { message } = App.useApp();
  const [busy, setBusy] = useState(false);
  return (
    <div style={{ maxWidth: 520 }}>
      <SubHead title="Change password" />
      <PasswordForm onDone={() => message.success("Password changed. Other sessions were signed out.")} />
      <SubHead title="Sessions" />
      <Flex align="center" justify="space-between" gap={16}>
        <Typography.Text type="secondary">Sign out on every other browser and device. This one stays signed in.</Typography.Text>
        <Popconfirm title="Sign out all other sessions?" okText="Sign out" onConfirm={async () => {
          setBusy(true);
          const res = await authClient.revokeOtherSessions();
          setBusy(false);
          if (res.error) message.error(res.error.message ?? "Failed");
          else message.success("Other sessions signed out");
        }}>
          <Button loading={busy}>Sign out other sessions</Button>
        </Popconfirm>
      </Flex>
    </div>
  );
}

// ---- Administration ----------------------------------------------------------------------------

const ASSISTANT_OPTIONS: { value: AgentSettings["assistant_provider"]; name: string; text: React.ReactNode; enabledKey: "claude_enabled" | "github_enabled" }[] = [
  { value: "claude", name: "Claude", text: <>Runs <code>claude -p</code> with the console's MCP tools, using the Claude login of this machine.</>, enabledKey: "claude_enabled" },
  { value: "github", name: "GitHub Copilot", text: <>Runs the <code>copilot</code> CLI with the same tools, using its local login (<code>copilot login</code> on the host).</>, enabledKey: "github_enabled" },
];

function AssistantSection({ data, onData }: { data: Settings; onData: (s: Settings) => void }) {
  const { message } = App.useApp();
  const [provider, setProvider] = useState(data.agents.assistant_provider);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function save() {
    setSaving(true);
    setError(null);
    try {
      onData(await api.saveSettings({ agents: { assistant_provider: provider } }));
      message.success("Assistant saved");
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setSaving(false);
    }
  }

  const chosen = ASSISTANT_OPTIONS.find((o) => o.value === provider)!;
  return (
    <div style={{ maxWidth: 680 }}>
      <SubHead title="Runs on" />
      <Flex vertical gap={10} style={{ marginBottom: 16 }} role="radiogroup" aria-label="Assistant provider">
        {ASSISTANT_OPTIONS.map((o) => {
          const on = data.agents[o.enabledKey];
          return (
            <button
              key={o.value}
              type="button"
              role="radio"
              aria-checked={provider === o.value}
              className={`choice-card ${provider === o.value ? "active" : ""}`}
              onClick={() => setProvider(o.value)}
            >
              <span className="choice-dot" />
              <span style={{ flex: 1, minWidth: 0 }}>
                <span className="choice-name">
                  {o.name}
                  {!on && <Tag color="warning" style={{ marginLeft: 8 }}>disabled in Agents</Tag>}
                </span>
                <span className="choice-text">{o.text}</span>
              </span>
            </button>
          );
        })}
      </Flex>
      <Typography.Paragraph type="secondary">
        Claude and GitHub Copilot keep separate conversations per project; switching back restores that provider's chat.
      </Typography.Paragraph>
      {!data.agents[chosen.enabledKey] && (
        <Alert type="warning" showIcon style={{ marginBottom: 16 }} title={`${chosen.name} agents are disabled (Settings → Agents), so the assistant can't run there.`} />
      )}
      {error && <Alert type="error" showIcon style={{ marginBottom: 16 }} title={error} />}
      <Button type="primary" loading={saving} disabled={provider === data.agents.assistant_provider} onClick={save}>Save</Button>
    </div>
  );
}

function AgentsSection({ data, onData }: { data: Settings; onData: (s: Settings) => void }) {
  const { message } = App.useApp();
  const [form, setForm] = useState<AgentSettings>(data.agents);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function save() {
    setSaving(true);
    setError(null);
    try {
      onData(await api.saveSettings({ agents: { claude_enabled: form.claude_enabled, github_enabled: form.github_enabled } }));
      message.success("Agent settings saved");
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setSaving(false);
    }
  }

  const selectedEnabled = form.assistant_provider === "github" ? form.github_enabled : form.claude_enabled;
  return (
    <div style={{ maxWidth: 680 }}>
      <Form layout="vertical" requiredMark={false}>
        <Form.Item label="Enable Claude agents">
          <Switch checked={form.claude_enabled} onChange={(v) => setForm((f) => ({ ...f, claude_enabled: v }))} />
        </Form.Item>
        <Form.Item label="Enable GitHub Copilot agents">
          <Switch checked={form.github_enabled} onChange={(v) => setForm((f) => ({ ...f, github_enabled: v }))} />
        </Form.Item>
      </Form>
      <Typography.Paragraph type="secondary">
        Both providers are enabled by default. Disabling one blocks new nodes and new runs, including schedules and triggers.
        Existing nodes and running work are kept. GitHub uses the installed <code>copilot</code> CLI and its local login;
        sign in with <code>copilot login</code> on the host if needed.
      </Typography.Paragraph>
      {!selectedEnabled && <Alert type="warning" showIcon style={{ marginBottom: 16 }} title="The assistant runs on this provider (Settings → Assistant): pick the other one there, or keep it enabled." />}
      {error && <Alert type="error" showIcon style={{ marginBottom: 16 }} title={error} />}
      <Button type="primary" loading={saving} onClick={save}>Save</Button>
    </div>
  );
}

function useSettingsForm(data: Settings, onData: (s: Settings) => void) {
  const { message } = App.useApp();
  const { token_set: _t, ...initial } = data.ntfy;
  const [form, setForm] = useState<SettingsInput>(initial);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const set = <K extends keyof SettingsInput>(k: K, v: SettingsInput[K]) => setForm((f) => ({ ...f, [k]: v }));

  async function save(extra: SettingsInput = {}, quiet = false): Promise<boolean> {
    setSaving(true);
    setError(null);
    try {
      onData(await api.saveSettings({ ...form, ...extra }));
      if (!quiet) message.success("Saved");
      return true;
    } catch (e) {
      setError((e as Error).message);
      return false;
    } finally {
      setSaving(false);
    }
  }
  return { form, set, save, saving, error };
}

function NotificationsSection({ data, onData }: { data: Settings; onData: (s: Settings) => void }) {
  const { message } = App.useApp();
  const { form, set, save, saving, error } = useSettingsForm(data, onData);
  const [token, setToken] = useState<string | null>(null); // null: unchanged
  const [testing, setTesting] = useState(false);
  const ntfyPublic = (form.server ?? "").replace(/\/+$/, "") === "https://ntfy.sh";
  const tokenPart = token !== null ? { token } : {};

  async function test() {
    if (!(await save(tokenPart, true))) return;
    setToken(null);
    setTesting(true);
    try {
      onData(await api.testNtfy());
      message.success("Test notification sent");
    } catch (e) {
      message.error((e as Error).message);
    } finally {
      setTesting(false);
    }
  }

  return (
    <div style={{ maxWidth: 680 }}>
      <SubHead title="ntfy" extra={<Flex align="center" gap={8}><Typography.Text type="secondary">Enabled</Typography.Text><Switch checked={form.enabled} onChange={(v) => set("enabled", v)} /></Flex>} />
      <Form layout="vertical" requiredMark={false}>
        <Flex gap={12}>
          <Form.Item label="Server" style={{ flex: 1 }}>
            <Input style={{ fontFamily: MONO, fontSize: 13 }} value={form.server} onChange={(e) => set("server", e.target.value)} placeholder="https://ntfy.sh" />
          </Form.Item>
          <Form.Item label="Topic" style={{ flex: 1 }}>
            <Input style={{ fontFamily: MONO, fontSize: 13 }} value={form.topic} onChange={(e) => set("topic", e.target.value)} placeholder="agents-x7k2…" />
          </Form.Item>
        </Flex>
        {ntfyPublic && (
          <Alert type="info" showIcon style={{ marginBottom: 16, fontSize: 12 }}
            title="On ntfy.sh anyone who knows the topic can read it. Use a long, random topic name or a reserved topic with an access token." />
        )}
        <Form.Item label="Access token" extra="Optional, for protected topics or your own server.">
          <Input.Password
            style={{ fontFamily: MONO, fontSize: 13 }}
            value={token ?? ""}
            onChange={(e) => setToken(e.target.value)}
            placeholder={data.ntfy.token_set ? "•••••• stored, leave empty to keep" : "tk_…"}
            autoComplete="new-password"
          />
          {data.ntfy.token_set && token === null && (
            <Button type="link" size="small" style={{ padding: 0 }} onClick={() => setToken("")}>Remove stored token</Button>
          )}
          {token === "" && data.ntfy.token_set && <Typography.Text type="warning" style={{ fontSize: 12 }}>Token will be removed on save</Typography.Text>}
        </Form.Item>
        <Form.Item label="Link to this app" extra="Where the notification's link points; use the address you open the app with on your phone.">
          <Input style={{ fontFamily: MONO, fontSize: 13 }} value={form.public_url} onChange={(e) => set("public_url", e.target.value)} />
        </Form.Item>
        <Flex gap={12} align="flex-start">
          <Form.Item label="Notify after" extra="No message if answered sooner." style={{ width: 190 }}>
            <InputNumber min={0} max={3600} value={form.delay_s} onChange={(v) => set("delay_s", v ?? 0)} suffix="s" style={{ width: "100%" }} />
          </Form.Item>
          <Form.Item label="Priority" style={{ width: 150 }}>
            <Select value={form.priority} onChange={(v) => set("priority", v)} options={PRIORITIES} />
          </Form.Item>
        </Flex>
      </Form>

      <SubHead title="When to notify" />
      <Flex vertical gap={14} style={{ marginBottom: 20 }}>
        <Flex align="flex-start" gap={12}>
          <Switch size="small" checked disabled style={{ marginTop: 3 }} />
          <span>
            An agent needs your input
            <Typography.Text type="secondary" style={{ display: "block", fontSize: 12 }}>A permission prompt, a question or the folder-trust dialog. Per agent under its configuration.</Typography.Text>
          </span>
        </Flex>
        <Flex align="flex-start" gap={12}>
          <Switch size="small" checked={form.notify_idle} onChange={(v) => set("notify_idle", v)} style={{ marginTop: 3 }} />
          <span>
            An agent has finished and waits for its next prompt
            <Typography.Text type="secondary" style={{ display: "block", fontSize: 12 }}>Terminal agents only; Claude reports this after about a minute idle.</Typography.Text>
          </span>
        </Flex>
        <Flex align="flex-start" gap={12}>
          <Switch size="small" checked={form.notify_inbox ?? true} onChange={(v) => set("notify_inbox", v)} style={{ marginTop: 3 }} />
          <span>
            A new item arrives in a project inbox
            <Typography.Text type="secondary" style={{ display: "block", fontSize: 12 }}>Sent right away, with a link to the inbox.</Typography.Text>
          </span>
        </Flex>
        <Flex align="flex-start" gap={12}>
          <Switch size="small" checked={form.notify_health ?? true} onChange={(v) => set("notify_health", v)} style={{ marginTop: 3 }} />
          <span>
            Health check finds an issue
            <Typography.Text type="secondary" style={{ display: "block", fontSize: 12 }}>
              A run takes longer than its project's limit, or a trigger's follow-up didn't start. Once per issue.
            </Typography.Text>
          </span>
        </Flex>
      </Flex>

      {error && <Alert type="error" showIcon title={error} style={{ marginBottom: 16 }} />}
      <Flex align="center" gap={10} wrap>
        <Button type="primary" loading={saving} onClick={() => save(tokenPart).then((ok) => ok && setToken(null))}>Save</Button>
        <Button icon={<SendOutlined />} loading={testing} disabled={!form.topic} onClick={test}>Save and send test</Button>
        {data.last_send.at && (
          <Typography.Text type={data.last_send.ok ? "secondary" : "danger"} style={{ fontSize: 12 }}>
            Last message {relTime(data.last_send.at)}: {data.last_send.ok ? "delivered to ntfy" : data.last_send.error}
          </Typography.Text>
        )}
      </Flex>
    </div>
  );
}

function ClaudeSection({ data, onData }: { data: Settings; onData: (s: Settings) => void }) {
  const { form, set, save, saving, error } = useSettingsForm(data, onData);
  const [checking, setChecking] = useState(false);
  const login = data.login;

  async function checkNow() {
    setChecking(true);
    try {
      onData(await api.checkLogin());
    } finally {
      setChecking(false);
    }
  }

  return (
    <div style={{ maxWidth: 680 }}>
      <SubHead title="Status" extra={<Button size="small" icon={<ReloadOutlined />} loading={checking} onClick={checkNow}>Check now</Button>} />
      <Flex align="center" gap={8} style={{ marginBottom: 20 }}>
        {login.logged_in === true && <><CheckCircleFilled style={{ color: C.idle }} /> Signed in{login.detail && <Typography.Text type="secondary"> · {login.detail}</Typography.Text>}</>}
        {login.logged_in === false && <><CloseCircleFilled style={{ color: C.dead }} /> Not signed in. Run <code>claude auth login</code> on this machine.</>}
        {login.logged_in == null && <><QuestionCircleFilled style={{ color: C.muted }} /> {login.error ?? "Not checked yet"}</>}
        {login.checked_at && <Typography.Text type="secondary" style={{ fontSize: 12, marginLeft: "auto" }}>checked {relTime(login.checked_at)}</Typography.Text>}
      </Flex>
      <SubHead title="Reminder" />
      <Flex align="center" gap={12} wrap style={{ marginBottom: 20 }}>
        <Switch size="small" checked={form.login_check} onChange={(v) => set("login_check", v)} />
        <span>Check every 10 minutes and send a reminder when signed out, every</span>
        <InputNumber size="small" min={0.5} max={168} step={1} value={form.login_remind_h} onChange={(v) => set("login_remind_h", v ?? 6)} suffix="h" style={{ width: 90 }} />
      </Flex>
      {error && <Alert type="error" showIcon title={error} style={{ marginBottom: 16 }} />}
      <Button type="primary" loading={saving} onClick={() => save({ login_check: form.login_check, login_remind_h: form.login_remind_h })}>Save</Button>
    </div>
  );
}
