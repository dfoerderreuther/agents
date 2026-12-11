import { useEffect, useState } from "react";
import { Alert, AutoComplete, Button, ColorPicker, Flex, Form, Input, Modal, Popconfirm, Segmented, Select, Space, Switch, Tabs, Tag, Typography } from "antd";
import { DeleteOutlined } from "@ant-design/icons";
import { api, isGitHubAgent, runsPerPrompt, type Agent, type AgentInput, type PermissionMode, type Project } from "../lib/api";
import { SWATCHES, nodeSlug, relativeTo, shortPath, slugify } from "../lib/format";
import { MONO } from "../theme";
import { NODE_MODAL_WIDTH } from "../lib/nodeLayout";
import OpenRouterFields from "./OpenRouterFields";

interface Props {
  agent?: Agent;
  /** New nodes: agent (Claude), OpenRouter agent or shell. */
  kind?: "agent" | "github" | "shell" | "openrouter";
  projects: Project[];
  defaultProjectId: string;
  fsRoot: string;
  /** New nodes: where to put them on the board. */
  position?: { x: number; y: number };
  /** Render the form in place (node detail view, Configuration tab) instead of a dialog. */
  inline?: boolean;
  onClose: () => void;
  /** After a delete; defaults to onSaved. */
  onDeleted?: () => void;
  /** created: the new node, when one was created. */
  onSaved: (created?: Agent) => void;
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

export default function AgentDialog({ agent, kind = "agent", projects, defaultProjectId, fsRoot, position, inline = false, onClose, onSaved, onDeleted }: Props) {
  const isShell = agent ? agent.kind === "shell" : kind === "shell";
  const isOpenRouter = agent ? agent.mode === "openrouter" : kind === "openrouter";
  const isGitHub = agent ? isGitHubAgent(agent) : kind === "github";
  const [form, setForm] = useState<AgentInput>({
    name: agent?.name ?? "",
    color: agent?.color ?? SWATCHES[Math.floor(Math.random() * SWATCHES.length)],
    home_dir: agent?.home_dir ?? "",
    command: agent?.command ?? (isShell || isOpenRouter ? "" : isGitHub ? "copilot" : "claude"),
    autostart: agent?.autostart ?? false,
    ...(isShell ? { shutdown_command: agent?.shutdown_command ?? "", open_url: agent?.open_url ?? "" } : {}),
    prompt: agent?.prompt ?? "",
    run: agent?.run ?? (isShell ? "service" : null),
    project_id: agent ? agent.project_id : defaultProjectId,
    mode: agent?.mode ?? (isShell ? "shell" : isOpenRouter ? "openrouter" : isGitHub ? "github_terminal" : "terminal"),
    permission_mode: agent?.permission_mode ?? "acceptEdits",
    allowed_tools: agent?.allowed_tools ?? "",
    keep_conversation: agent?.keep_conversation ?? true,
    model: agent?.model ?? null,
    notify_input: agent?.notify_input ?? "auto",
    ...(!isShell && !isOpenRouter ? { system: agent?.system ?? "", greet: agent?.greet ?? false, show_tab: agent?.show_tab ?? false } : {}),
    ...(isOpenRouter ? {
      output: agent?.output ?? "text",
      system: agent?.system ?? "",
      output_folder: agent?.output_folder ?? "output",
      api_key: agent?.api_key ?? null,
      aspect_ratio: agent?.aspect_ratio ?? null,
      resolution: agent?.resolution ?? null,
      duration: agent?.duration ?? null,
    } : {}),
  });
  const commandSetsModel = /(^|\s)--model(\s|=)/.test(form.command);
  const headless = runsPerPrompt(form);
  const shell = form.mode === "shell";
  const project = projects.find((p) => p.id === form.project_id);
  const initialSub = agent && project ? relativeTo(agent.home_dir, project.folder) : null;
  // Agents work in the project folder; an own (or shared) subfolder is the exception.
  const [useSub, setUseSub] = useState(!!initialSub);
  const [sub, setSub] = useState(initialSub ?? "");
  const [existing, setExisting] = useState<string[]>([]);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const set = <K extends keyof AgentInput>(k: K, v: AgentInput[K]) => setForm((f) => ({ ...f, [k]: v }));

  useEffect(() => {
    setExisting([]);
    if (!project) return;
    api.fsList(project.folder, project.folder).then((l) => setExisting(l.entries.map((e) => e.name).filter((n) => n !== ".agentsproject"))).catch(() => {});
  }, [project?.id]);

  const subValid = /^[^/\\]+(\/[^/\\]+)*$/.test(sub) && !sub.split("/").some((p) => p === ".." || p === ".");
  const subIsNew = sub && subValid && !existing.includes(sub.split("/")[0]);

  async function submit() {
    if (!form.name.trim()) return setError("Give the node a name");
    if (!project) return setError("Pick a project");
    if (isOpenRouter && !form.model) return setError("Pick a model");
    let home = project.folder;
    if (useSub) {
      if (!subValid) return setError("Enter a subfolder name inside the project folder");
      home = `${project.folder}/${sub.replace(/\/+$/, "")}`;
    }
    setSaving(true);
    setError(null);
    const payload = {
      ...form,
      home_dir: home,
      create_home: useSub,
      allowed_tools: form.allowed_tools?.trim() || null,
      model: form.model?.trim() || null,
      ...(isOpenRouter ? { output_folder: form.output_folder?.trim().replace(/^\.\/|\/+$/g, "") || "output" } : {}),
    };
    try {
      if (agent) {
        const { project_id: _p, ...rest } = payload;
        await api.update(agent.id, rest);
      } else {
        const created = await api.create({ ...payload, board_x: position?.x, board_y: position?.y });
        onSaved(created);
        return;
      }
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
    (onDeleted ?? onSaved)();
  }

  const footer = (
        <Flex align="center" gap={8}>
          {agent && (
            <Popconfirm title={`Delete ${agent.name}?`} description={<>Its session is stopped and <code>.agentsproject/{agent.slug}</code> is removed. Other files stay.</>} okText="Delete" okButtonProps={{ danger: true }} onConfirm={remove}>
              <Button type="text" danger icon={<DeleteOutlined />}>Delete</Button>
            </Popconfirm>
          )}
          <div style={{ flex: 1 }} />
          {!inline && <Button onClick={onClose}>Cancel</Button>}
          <Button type="primary" loading={saving} onClick={submit}>{agent ? "Save" : isShell ? "Create shell" : isOpenRouter ? "Create OpenRouter agent" : isGitHub ? "Create GitHub Copilot agent" : "Create agent"}</Button>
        </Flex>
  );
  const generalPart = (<>
        <Flex gap={12} align="flex-end">
          <Form.Item label="Name" style={{ flex: 1 }} extra={<>Configuration in <code>.agentsproject/{form.name.trim() ? nodeSlug(form.name) : "…"}</code></>}>
            <Input autoFocus={!inline} maxLength={60} placeholder={isShell ? "e.g. dev-server" : isOpenRouter ? "e.g. cover-image" : "e.g. docs-writer"} value={form.name} onChange={(e) => set("name", e.target.value)} onPressEnter={submit} />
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

        {!agent && projects.length > 1 && (
          <Form.Item label="Project">
            <Select
              value={form.project_id}
              onChange={(v) => set("project_id", v)}
              options={projects.map((p) => ({
                value: p.id,
                label: (
                  <Flex align="center" gap={8}>
                    <span className="swatch" style={{ background: p.color }} /> {p.name}
                  </Flex>
                ),
              }))}
            />
          </Form.Item>
        )}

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
            ) : "Works in the project folder, like most nodes of the project."}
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
        ) : null}

        {isOpenRouter ? (
          <OpenRouterFields form={form} set={set} workdir={useSub ? sub.replace(/\/+$/, "") || "." : "."} />
        ) : shell ? (
          <Form.Item
            label="Runs as"
            extra={form.run === "job"
              ? "Runs its command once (started by a trigger, a schedule or Start) and finishes; triggers after it fire with the exit code."
              : "Keeps running, e.g. a dev server: its output is the log. Never finishes, so it doesn't fire 'after' triggers."}
          >
            <Segmented
              value={form.run ?? "service"}
              onChange={(v) => set("run", v as AgentInput["run"])}
              options={[{ value: "service", label: "Service" }, { value: "job", label: "Job" }]}
            />
          </Form.Item>
        ) : (
          <Form.Item
            label="Runs as"
            extra={headless
              ? `Each prompt (typed, from a trigger or schedule) runs ${isGitHub ? "copilot" : "claude"} -p once, with no terminal. Uses the same local login as terminal agents. Shows a transcript instead of a terminal.`
              : `${isGitHub ? "GitHub Copilot" : "Claude"} in a live terminal session you can watch and type into.`}
          >
            <Segmented
              value={form.mode}
              onChange={(v) => set("mode", v as AgentInput["mode"])}
              options={isGitHub ? [
                { value: "github_terminal", label: "GitHub Copilot" },
                { value: "github", label: "GitHub Copilot headless" },
              ] : [
                { value: "terminal", label: "Claude" },
                { value: "headless", label: "Claude headless" },
              ]}
            />
          </Form.Item>
        )}

</>);
  const commandPart = (<>
        {!isOpenRouter && <Form.Item
          label={shell ? (form.run === "job" ? "Command" : "Startup command (optional)") : "Command"}
          extra={isGitHub
            ? headless
              ? <span>Must start with <code>copilot</code>. Prompt, output format and session flags are added per run.</span>
              : <span>Runs <code>copilot</code> in a live terminal. Model, permissions and lifecycle hooks are added; the conversation resumes at the next start when enabled.</span>
            : headless
            ? <span>Must start with <code>claude</code>; options like <code>--model opus</code> are kept. <code>-p</code>, output format and session flags are added per run.</span>
            : shell
              ? form.run === "job"
                ? <span>Runs in a login shell in the working folder, e.g. <code>npm test</code>. Trigger values arrive as <code>$AGENTS_PROMPT</code>, <code>$AGENTS_FILE</code>, <code>$AGENTS_SOURCE</code>…</span>
                : <span>Runs when the session starts, e.g. <code>./start.sh</code> or <code>npm run dev</code>. When it ends you get the shell prompt. Empty: just a shell.</span>
              : <span>Runs in a login shell in the working folder. Try <code>claude --continue</code> or <code>claude --model opus</code>.</span>}
        >
          <Input prefix={<span style={{ color: form.color, fontFamily: MONO }}>$</span>} style={{ fontFamily: MONO, fontSize: 13 }}
            placeholder={shell ? (form.run === "job" ? "npm test" : "npm run dev") : isGitHub ? "copilot" : "claude"}
            value={form.command} onChange={(e) => set("command", e.target.value)} />
        </Form.Item>}
        {shell && <Form.Item
          label="Open URL after start (optional)"
          extra="Adds a link to the node. Opens in a new tab after you click Start or Restart; automatic starts do not open it. The URL opens when the start request succeeds, without waiting for the web server to be ready."
        >
          <Input
            style={{ fontFamily: MONO, fontSize: 13 }}
            placeholder="http://localhost:3000"
            value={form.open_url ?? ""}
            onChange={(e) => set("open_url", e.target.value)}
          />
        </Form.Item>}
        {shell && <Form.Item
          label="Shutdown command (optional)"
          extra={`Runs in the working folder on Pause, Stop, Restart and server shutdown. It has ${project?.shutdown_timeout ?? 10} seconds before remaining managed processes are terminated. Change the timeout in project settings.`}
        >
          <Input.TextArea
            autoSize={{ minRows: 3, maxRows: 10 }}
            style={{ fontFamily: MONO, fontSize: 13 }}
            placeholder="./stop.sh"
            value={form.shutdown_command ?? ""}
            onChange={(e) => set("shutdown_command", e.target.value)}
          />
        </Form.Item>}

</>);
  const modelPart = shell ? null : (<>
        {!isOpenRouter && <Form.Item
          label="Model"
          extra={commandSetsModel ? "The command sets --model; it wins over this choice." : isGitHub ? "Type a Copilot model ID, or leave empty to use Copilot's configured default." : "Pick an alias or type a full model name. Empty: claude's default. Running terminal agents pick it up at their next start."}
        >
          <AutoComplete
            value={form.model ?? ""}
            onChange={(v) => set("model", v || null)}
            options={isGitHub ? [] : MODEL_OPTIONS}
            disabled={commandSetsModel}
            placeholder="Default"
            allowClear
            style={{ fontFamily: MONO }}
          />
        </Form.Item>}

</>);
  const notifyPart = shell ? null : (<>
        <Form.Item
          label={isOpenRouter ? "Notify when a run fails" : "Notify when it needs input"}
          extra={isOpenRouter ? "Push notification (see Settings) when a generation fails." : headless
            ? "Push notification (see Settings) when a run fails or a tool was denied."
            : "Push notification (see Settings) when it waits at a permission prompt, a question or another decision."}
        >
          <Select
            value={form.notify_input}
            onChange={(v) => set("notify_input", v)}
            options={[
              { value: "auto", label: "Automatic: only when a trigger runs it (unattended)" },
              { value: "on", label: "Always" },
              { value: "off", label: "Never" },
            ]}
          />
        </Form.Item>
</>);
  const instructionsPart = shell ? null : (<>
        {isOpenRouter && (
          <Form.Item
            label="System prompt (system.md)"
            extra="Sent with every run: the instructions, e.g. the style. For text models it is the system message; for images and videos it goes in front of the prompt."
          >
            <Input.TextArea
              autoSize={{ minRows: 3, maxRows: 12 }}
              style={{ fontFamily: MONO, fontSize: 13 }}
              placeholder={form.output === "image" ? "Create a portrait photo of this person: studio light, neutral background, 85 mm." : "You write short, friendly product descriptions."}
              value={form.system ?? ""}
              onChange={(e) => set("system", e.target.value)}
            />
          </Form.Item>
        )}
        {!isOpenRouter && !shell && (
          <Form.Item
            label="Intro (system.md, optional)"
            extra={<>Who this agent is and how it works, {isGitHub ? "added as instructions to every Copilot prompt" : "added to Claude's system prompt for every session and run"}: e.g.
              what to ask the user for, in which format, and what file the result is and where it goes (<code>./inbox/open</code>). A running session picks up changes when restarted.</>}
          >
            <Input.TextArea
              autoSize={{ minRows: 6, maxRows: 18 }}
              style={{ fontFamily: MONO, fontSize: 13 }}
              placeholder={"You help create change requests. Ask the user for: title, affected system, reason, risk, rollback plan.\nWhen everything is complete, write the change request as Markdown to ./inbox/open/CR-<date>-<slug>.md using the template in templates/cr.md."}
              value={form.system ?? ""}
              onChange={(e) => set("system", e.target.value)}
            />
            {!headless && (
              <Flex align="center" gap={8} style={{ marginTop: 8 }}>
                <Switch size="small" checked={!!form.greet} disabled={!(form.system ?? "").trim() && !(form.prompt ?? "").trim()} onChange={(v) => set("greet", v)} />
                <Typography.Text type="secondary" style={{ fontSize: 12.5 }}>
                  The agent starts the conversation when the session starts: it introduces itself and asks for what it
                  needs (without an intro, the prompt is its first message)
                </Typography.Text>
              </Flex>
            )}
          </Form.Item>
        )}
        <Form.Item
          label={isOpenRouter ? "User prompt (prompt.md, optional)" : "Prompt (prompt.md)"}
          extra={isOpenRouter
            ? "Used by the Run button and by triggers without a prompt of their own. A trigger with a prompt (e.g. {last_line} of a file) replaces it. A file from a trigger goes along: text is appended, images are image input."
            : "What this agent does when it runs: used by the Run button and by triggers and schedules that have no prompt of their own."}
        >
          <Input.TextArea
            autoSize={{ minRows: isOpenRouter ? 3 : 6, maxRows: isOpenRouter ? 12 : 18 }}
            style={{ fontFamily: MONO, fontSize: 13 }}
            placeholder={isOpenRouter
              ? form.output === "image" ? "Max Klee" : form.output === "video" ? "Slow drone shot over a misty forest at sunrise" : "Summarise the attached file in five bullet points."
              : "Check open issues labelled 'bug' and summarise what changed since yesterday."}
            value={form.prompt}
            onChange={(e) => set("prompt", e.target.value)}
          />
        </Form.Item>
</>);
  const runPart = (<>
        {headless || isGitHub ? (
          <>
            <Flex gap={12}>
              <Form.Item label="Permissions" style={{ width: 230 }}>
                <Select<PermissionMode>
                  value={form.permission_mode}
                  onChange={(v) => set("permission_mode", v)}
                  options={isGitHub ? [
                    { value: "acceptEdits", label: "Accept edits", hint: headless ? "Allow file reads and writes; commands need an explicit tool rule." : "Allow file reads and writes; other requests use Copilot's interactive permissions." },
                    { value: "auto", label: "Assisted approval", hint: "Copilot's safety judge reviews tool requests. It is not a security boundary." },
                    { value: "dontAsk", label: headless ? "Only listed tools" : "Read and listed tools", hint: headless ? "Allow file reads and the native Copilot rules listed here." : "Allow file reads and listed rules; other requests use Copilot's interactive permissions." },
                    { value: "plan", label: "Plan only", hint: "Copilot plan mode; file writes and shell tools are denied." },
                    { value: "bypassPermissions", label: "Allow all", hint: "Allow tools, paths and URLs without asking, subject to organization policy." },
                  ] : PERMISSION_OPTIONS}
                  popupMatchSelectWidth={360}
                  optionRender={(o) => (
                    <div>
                      <div>{o.label}</div>
                      <Typography.Text type="secondary" style={{ fontSize: 12, whiteSpace: "normal" }}>{o.data.hint}</Typography.Text>
                    </div>
                  )}
                />
              </Form.Item>
              <Form.Item label="Also allow" style={{ flex: 1 }} extra={isGitHub ? "Native Copilot rules, one per line." : "Optional tool rules, space or comma separated."}>
                <Input.TextArea autoSize={{ minRows: 1, maxRows: 5 }} style={{ fontFamily: MONO, fontSize: 13 }}
                  placeholder={isGitHub ? "shell(npm test)\nshell(git diff)" : "Bash(npm test) Bash(git diff *)"}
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
                {headless ? "Keep the conversation between runs" : "Resume the conversation when restarted"}
                <Typography.Text type="secondary" style={{ display: "block", fontSize: 12 }}>
                  {headless ? "Off: every prompt starts fresh, without earlier context." : "Off: restarting starts fresh. Turns in a live terminal share context."}
                </Typography.Text>
              </span>
            </Flex>
          </>
        ) : null}
        {headless || isOpenRouter ? null : (
          <Flex align="center" gap={12} style={{ marginBottom: 20 }}>
            <Switch size="small" checked={form.autostart} onChange={(v) => set("autostart", v)} />
            <span>
              Start automatically
              <Typography.Text type="secondary" style={{ display: "block", fontSize: 12 }}>
                When the server starts or this project resumes.
              </Typography.Text>
            </span>
          </Flex>
        )}

</>);
  const tabPart = (
    <Flex align="center" gap={12} style={{ marginBottom: 20 }}>
      <Switch size="small" checked={!!form.show_tab} onChange={(v) => set("show_tab", v)} />
      <span>
        Show as a tab next to Inbox
        <Typography.Text type="secondary" style={{ display: "block", fontSize: 12 }}>
          For agents people talk to, e.g. a change request interviewer: one click from the project, no need to find it on the board.
        </Typography.Text>
      </span>
    </Flex>
  );
  const errorPart = error && <Alert type="error" showIcon title={error} style={{ marginTop: 16 }} />;
  // Claude agents: three tabs in a wide dialog; shells and OpenRouter agents: one page
  const tabbed = !shell && !isOpenRouter;
  const body = tabbed ? (
      <Form layout="vertical" requiredMark={false} style={{ marginTop: 6 }}>
        <Tabs
          className="agent-tabs"
          items={[
            { key: "general", label: "General", children: <div className="agent-tab agent-general">{generalPart}{modelPart}</div> },
            { key: "instructions", label: "Instructions", children: <div className="agent-tab agent-instructions">{instructionsPart}</div> },
            { key: "behaviour", label: "Behaviour", children: <div className="agent-tab node-form-columns"><div>{tabPart}{commandPart}{notifyPart}</div><div>{runPart}</div></div> },
          ]}
        />
        {errorPart}
      </Form>
  ) : (
      <Form layout="vertical" requiredMark={false} style={{ marginTop: 18 }}>
        <div className="node-form-columns">
          <div>{generalPart}</div>
          <div>{commandPart}{modelPart}{notifyPart}{instructionsPart}{runPart}</div>
        </div>
        {errorPart}
      </Form>
  );

  if (inline) {
    return (
      <div className="node-config">
        <div className="node-config-body">{body}</div>
        <div className="node-config-foot">{footer}</div>
      </div>
    );
  }
  return (
    <Modal
      open
      width={NODE_MODAL_WIDTH}
      onCancel={onClose}
      destroyOnHidden
      title={
        <Flex align="center" gap={10}>
          <span className="agent-bar" style={{ background: form.color, height: 20, boxShadow: `0 0 12px ${form.color}66` }} />
          {agent ? `Configure ${agent.name}` : isShell ? "New shell" : isOpenRouter ? "New OpenRouter agent" : isGitHub ? "New GitHub Copilot agent" : "New Claude agent"}
        </Flex>
      }
      footer={footer}
    >
      {body}
    </Modal>
  );
}
