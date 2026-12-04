import { useEffect, useState } from "react";
import { Alert, AutoComplete, Button, Card, ColorPicker, Flex, Form, Input, Modal, Popconfirm, Segmented, Select, Space, Switch, Tag, Typography } from "antd";
import { DeleteOutlined, FolderOpenOutlined } from "@ant-design/icons";
import { api, type Agent, type AgentInput, type PermissionMode, type Project } from "../lib/api";
import { SWATCHES, relativeTo, shortPath, slugify } from "../lib/format";
import { MONO } from "../theme";
import FolderPicker from "./FolderPicker";

interface Props {
  agent?: Agent;
  projects: Project[];
  defaultProjectId?: string | null;
  fsRoot: string;
  onClose: () => void;
  onSaved: () => void;
}

const MODEL_OPTIONS = [
  { value: "opus", label: <span>opus <span style={{ opacity: 0.5 }}>· latest Opus</span></span> },
  { value: "sonnet", label: <span>sonnet <span style={{ opacity: 0.5 }}>· latest Sonnet</span></span> },
  { value: "haiku", label: <span>haiku <span style={{ opacity: 0.5 }}>· latest Haiku, fastest</span></span> },
  { value: "fable", label: <span>fable <span style={{ opacity: 0.5 }}>· latest Fable</span></span> },
];

const PERMISSION_OPTIONS: { value: PermissionMode; label: string; hint: string }[] = [
  { value: "acceptEdits", label: "Accept edits", hint: "File edits in its folders are allowed; other tools only if listed under Also allow." },
  { value: "auto", label: "Auto", hint: "Claude's auto mode decides which actions are safe to run without asking." },
  { value: "dontAsk", label: "Only listed tools", hint: "Only tools listed under Also allow (plus read-only tools)." },
  { value: "plan", label: "Plan only", hint: "Read and plan, no changes." },
  { value: "bypassPermissions", label: "Bypass all checks", hint: "Everything is allowed. Use only in a sandbox." },
];

const CRON_PRESETS = [
  { label: "Every 10 min", expr: "*/10 * * * *" },
  { label: "Hourly", expr: "0 * * * *" },
  { label: "Weekdays 9:00", expr: "0 9 * * 1-5" },
  { label: "Daily 18:00", expr: "0 18 * * *" },
  { label: "Midnight", expr: "0 0 * * *" },
  { label: "Mondays 8:00", expr: "0 8 * * 1" },
];

export default function AgentDialog({ agent, projects, defaultProjectId, fsRoot, onClose, onSaved }: Props) {
  const [form, setForm] = useState<AgentInput>({
    name: agent?.name ?? "",
    color: agent?.color ?? SWATCHES[Math.floor(Math.random() * SWATCHES.length)],
    home_dir: agent?.home_dir ?? "",
    command: agent?.command ?? "claude",
    autostart: agent?.autostart ?? false,
    cron_enabled: agent?.cron_enabled ?? false,
    cron_expr: agent?.cron_expr ?? "0 9 * * 1-5",
    cron_prompt: agent?.cron_prompt ?? "",
    project_id: agent ? agent.project_id : (defaultProjectId ?? null),
    mode: agent?.mode ?? "terminal",
    permission_mode: agent?.permission_mode ?? "acceptEdits",
    allowed_tools: agent?.allowed_tools ?? "",
    keep_conversation: agent?.keep_conversation ?? true,
    model: agent?.model ?? null,
    notify_input: agent?.notify_input ?? "auto",
  });
  const commandSetsModel = /(^|\s)--model(\s|=)/.test(form.command);
  const headless = form.mode === "headless";
  const shell = form.mode === "shell";
  const project = projects.find((p) => p.id === form.project_id);
  const initialSub = agent && project ? relativeTo(agent.home_dir, project.folder) : null;
  // Agents work in the project folder; an own (or shared) subfolder is the exception.
  const [useSub, setUseSub] = useState(!!initialSub);
  const [sub, setSub] = useState(initialSub ?? "");
  const [existing, setExisting] = useState<string[]>([]);
  const [picking, setPicking] = useState(!agent && !project);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const set = <K extends keyof AgentInput>(k: K, v: AgentInput[K]) => setForm((f) => ({ ...f, [k]: v }));

  useEffect(() => {
    setExisting([]);
    if (!project) return;
    api.fsList(project.folder, project.folder).then((l) => setExisting(l.entries.map((e) => e.name))).catch(() => {});
  }, [project?.id]);

  const subValid = /^[^/\\]+(\/[^/\\]+)*$/.test(sub) && !sub.split("/").some((p) => p === ".." || p === ".");
  const subIsNew = sub && subValid && !existing.includes(sub.split("/")[0]);

  async function submit() {
    if (!form.name.trim()) return setError("Give the agent a name");
    let home = form.home_dir;
    if (project) {
      if (!useSub) home = project.folder;
      else if (!subValid) return setError("Enter a subfolder name inside the project folder");
      else home = `${project.folder}/${sub.replace(/\/+$/, "")}`;
    } else if (!home) {
      return setError("Pick a home folder");
    }
    setSaving(true);
    setError(null);
    const payload = {
      ...form,
      home_dir: home,
      create_home: !!project && useSub,
      cron_expr: form.cron_expr?.trim() || null,
      cron_prompt: form.cron_prompt?.trim() || null,
      allowed_tools: form.allowed_tools?.trim() || null,
      model: form.model?.trim() || null,
    };
    try {
      if (agent) await api.update(agent.id, payload);
      else await api.create(payload);
      onSaved();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSaving(false);
    }
  }

  async function remove() {
    if (!agent) return;
    await api.remove(agent.id);
    onSaved();
  }

  return (
    <Modal
      open
      width={640}
      onCancel={onClose}
      destroyOnHidden
      title={
        <Flex align="center" gap={10}>
          <span className="agent-bar" style={{ background: form.color, height: 20, boxShadow: `0 0 12px ${form.color}66` }} />
          {agent ? `Configure ${agent.name}` : "New agent"}
        </Flex>
      }
      footer={
        <Flex align="center" gap={8}>
          {agent && (
            <Popconfirm title="Delete this agent?" description="Its session is stopped. Files stay on disk." okText="Delete" okButtonProps={{ danger: true }} onConfirm={remove}>
              <Button type="text" danger icon={<DeleteOutlined />}>Delete</Button>
            </Popconfirm>
          )}
          <div style={{ flex: 1 }} />
          <Button onClick={onClose}>Cancel</Button>
          <Button type="primary" loading={saving} onClick={submit}>{agent ? "Save" : "Create agent"}</Button>
        </Flex>
      }
    >
      <Form layout="vertical" requiredMark={false} style={{ marginTop: 18 }}>
        <Flex gap={12} align="flex-end">
          <Form.Item label="Name" style={{ flex: 1 }}>
            <Input autoFocus maxLength={60} placeholder="e.g. docs-writer" value={form.name} onChange={(e) => set("name", e.target.value)} onPressEnter={submit} />
          </Form.Item>
          <Form.Item label="Color">
            <ColorPicker
              value={form.color}
              disabledAlpha
              presets={[{ label: "Palette", colors: SWATCHES, defaultOpen: true }]}
              onChange={(c) => set("color", c.toHexString())}
            />
          </Form.Item>
        </Flex>

        <Form.Item label="Project">
          <Select
            value={form.project_id ?? ""}
            onChange={(v) => {
              const id = v || null;
              set("project_id", id);
              if (!id) set("home_dir", "");
              setPicking(!id);
            }}
            options={[
              ...projects.map((p) => ({
                value: p.id,
                label: (
                  <Flex align="center" gap={8}>
                    <span className="swatch" style={{ background: p.color }} /> {p.name}
                  </Flex>
                ),
              })),
              { value: "", label: <Typography.Text type="secondary">No project</Typography.Text> },
            ]}
          />
        </Form.Item>

        {project ? (
          <Form.Item
            label="Working folder"
            extra={useSub ? (
              <Flex wrap gap={6} align="center" style={{ marginTop: 6 }}>
                {subIsNew && <Typography.Text type="success" style={{ fontSize: 12, marginRight: 4 }}>↳ will be created</Typography.Text>}
                {existing.length > 0 && <Typography.Text type="secondary" style={{ fontSize: 12 }}>existing (can be shared):</Typography.Text>}
                {existing.slice(0, 12).map((name) => (
                  <Tag.CheckableTag key={name} checked={sub === name} className="mono" style={{ fontSize: 11.5 }} onChange={() => setSub(name)}>
                    {name}
                  </Tag.CheckableTag>
                ))}
              </Flex>
            ) : "The agent works in the project folder, like the other agents of the project."}
          >
            <Flex vertical gap={8}>
              <Segmented
                value={useSub ? "sub" : "project"}
                onChange={(v) => {
                  const on = v === "sub";
                  setUseSub(on);
                  if (on && !sub) setSub(slugify(form.name));
                }}
                options={[{ value: "project", label: "Project folder" }, { value: "sub", label: "Subfolder" }]}
              />
              <Space.Compact block>
                <Space.Addon>
                  <span className="mono" style={{ fontSize: 12, display: "inline-flex", alignItems: "center", gap: 6, maxWidth: useSub ? 260 : undefined, overflow: "hidden", textOverflow: "ellipsis" }}>
                    <span className="swatch" style={{ background: project.color, width: 8, height: 8 }} />
                    {shortPath(project.folder, fsRoot)}{useSub ? "/" : ""}
                  </span>
                </Space.Addon>
                {useSub && (
                  <Input
                    style={{ fontFamily: MONO, fontSize: 13 }}
                    placeholder="subfolder"
                    status={sub && !subValid ? "error" : undefined}
                    value={sub}
                    onChange={(e) => setSub(e.target.value)}
                  />
                )}
              </Space.Compact>
            </Flex>
          </Form.Item>
        ) : (
          <Form.Item label="Working folder">
            {picking ? (
              <FolderPicker start={form.home_dir || undefined} onPick={(p) => { set("home_dir", p); setPicking(false); }} onCancel={() => setPicking(false)} />
            ) : (
              <Button block icon={<FolderOpenOutlined />} onClick={() => setPicking(true)} style={{ justifyContent: "flex-start", fontFamily: MONO, fontSize: 13 }}>
                {form.home_dir ? shortPath(form.home_dir, fsRoot) : "Select or create a folder…"}
              </Button>
            )}
          </Form.Item>
        )}

        <Form.Item
          label="Runs as"
          extra={headless
            ? "Each prompt (typed, scheduled or from a trigger) runs claude -p once, with no terminal. Same claude login as terminal agents. Shows a transcript instead of a terminal."
            : shell
              ? "A plain shell in the working folder. Optionally runs a startup command (e.g. a dev server); its output is the log you see."
              : "Claude in a live terminal session you can watch and type into."}
        >
          <Segmented
            value={form.mode}
            onChange={(v) => {
              const next = v as AgentInput["mode"];
              setForm((f) => ({
                ...f,
                mode: next,
                // The default "claude" command makes no sense for a shell, and vice versa.
                command: next === "shell" && f.command.trim() === "claude" ? "" : next !== "shell" && !f.command.trim() ? "claude" : f.command,
              }));
            }}
            options={[
              { value: "terminal", label: "Claude" },
              { value: "headless", label: "Claude headless" },
              { value: "shell", label: "Shell" },
            ]}
          />
        </Form.Item>

        <Form.Item
          label={shell ? "Startup command (optional)" : "Command"}
          extra={headless
            ? <span>Must start with <code>claude</code>; options like <code>--model opus</code> are kept. <code>-p</code>, output format and session flags are added per run.</span>
            : shell
              ? <span>Runs when the session starts, e.g. <code>./start.sh</code> or <code>npm run dev</code>. When it ends you get the shell prompt. Empty: just a shell.</span>
              : <span>Runs in a login shell in the working folder. Try <code>claude --continue</code> or <code>claude --model opus</code>.</span>}
        >
          <Input prefix={<span style={{ color: form.color, fontFamily: MONO }}>$</span>} style={{ fontFamily: MONO, fontSize: 13 }}
            placeholder={shell ? "npm run dev" : "claude"}
            value={form.command} onChange={(e) => set("command", e.target.value)} />
        </Form.Item>

        {!shell && (<>
        <Form.Item
          label="Model"
          extra={commandSetsModel ? "The command sets --model; it wins over this choice." : "Pick an alias or type a full model name. Empty: claude's default. Running terminal agents pick it up at their next start."}
        >
          <AutoComplete
            value={form.model ?? ""}
            onChange={(v) => set("model", v || null)}
            options={MODEL_OPTIONS}
            disabled={commandSetsModel}
            placeholder="Default"
            allowClear
            style={{ fontFamily: MONO }}
          />
        </Form.Item>

        <Form.Item
          label="Notify when it needs input"
          extra={headless
            ? "Push notification (see Settings) when a run fails or a tool was denied."
            : "Push notification (see Settings) when it waits at a permission prompt, a question or another decision."}
        >
          <Select
            value={form.notify_input}
            onChange={(v) => set("notify_input", v)}
            options={[
              { value: "auto", label: "Automatic: only when scheduled or triggered by another agent" },
              { value: "on", label: "Always" },
              { value: "off", label: "Never" },
            ]}
          />
        </Form.Item>
        </>)}

        {headless ? (
          <>
            <Flex gap={12}>
              <Form.Item label="Permissions" style={{ width: 230 }}>
                <Select<PermissionMode>
                  value={form.permission_mode}
                  onChange={(v) => set("permission_mode", v)}
                  options={PERMISSION_OPTIONS}
                  popupMatchSelectWidth={360}
                  optionRender={(o) => (
                    <div>
                      <div>{o.label}</div>
                      <Typography.Text type="secondary" style={{ fontSize: 12, whiteSpace: "normal" }}>{o.data.hint}</Typography.Text>
                    </div>
                  )}
                />
              </Form.Item>
              <Form.Item label="Also allow" style={{ flex: 1 }} extra="Optional tool rules, space or comma separated.">
                <Input style={{ fontFamily: MONO, fontSize: 13 }} placeholder="Bash(npm test) Bash(git diff *)"
                  value={form.allowed_tools ?? ""} onChange={(e) => set("allowed_tools", e.target.value)} />
              </Form.Item>
            </Flex>
            {form.permission_mode === "bypassPermissions" && (
              <Alert type="warning" showIcon style={{ marginBottom: 16 }}
                title="No permission checks: the agent can run any command and change any file it can reach, without asking." />
            )}
            <Flex align="center" gap={12} style={{ marginBottom: 20 }}>
              <Switch size="small" checked={form.keep_conversation} onChange={(v) => set("keep_conversation", v)} />
              <span>
                Keep the conversation between runs
                <Typography.Text type="secondary" style={{ display: "block", fontSize: 12 }}>
                  Off: every prompt starts fresh, without earlier context.
                </Typography.Text>
              </span>
            </Flex>
          </>
        ) : (
          <Flex align="center" gap={12} style={{ marginBottom: 20 }}>
            <Switch size="small" checked={form.autostart} onChange={(v) => set("autostart", v)} />
            <span>Start automatically when the server starts</span>
          </Flex>
        )}

        <Card
          size="small"
          title={
            <div style={{ padding: "4px 0" }}>
              <div style={{ fontWeight: 500 }}>Scheduled prompt</div>
              <Typography.Text type="secondary" style={{ fontSize: 12, fontWeight: 400 }}>{headless ? "Runs a prompt on a cron schedule" : shell ? "Types a command into the shell on a cron schedule" : "Types a prompt into the session on a cron schedule"}</Typography.Text>
            </div>
          }
          extra={<Switch checked={form.cron_enabled} onChange={(v) => set("cron_enabled", v)} />}
          styles={{ body: { display: form.cron_enabled ? "block" : "none" } }}
        >
          <Form.Item label="Cron expression" extra="minute hour day-of-month month weekday, server-local time" style={{ marginBottom: 12 }}>
            <Input style={{ fontFamily: MONO }} placeholder="0 9 * * 1-5" value={form.cron_expr ?? ""} onChange={(e) => set("cron_expr", e.target.value)} />
          </Form.Item>
          <Flex wrap gap={6} style={{ marginBottom: 16 }}>
            {CRON_PRESETS.map((p) => (
              <Tag.CheckableTag key={p.expr} checked={form.cron_expr === p.expr} onChange={() => set("cron_expr", p.expr)}>
                {p.label}
              </Tag.CheckableTag>
            ))}
          </Flex>
          <Form.Item label="Prompt" style={{ marginBottom: 0 }}>
            <Input.TextArea
              autoSize={{ minRows: 3, maxRows: 10 }}
              style={{ fontFamily: MONO, fontSize: 13 }}
              placeholder="Check open issues labelled 'bug' and summarise what changed since yesterday."
              value={form.cron_prompt ?? ""}
              onChange={(e) => set("cron_prompt", e.target.value)}
            />
          </Form.Item>
        </Card>

        {error && <Alert type="error" showIcon title={error} style={{ marginTop: 16 }} />}
      </Form>
    </Modal>
  );
}
