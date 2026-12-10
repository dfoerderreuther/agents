import { useEffect, useState } from "react";
import { Alert, App, Button, Descriptions, Flex, Form, Input, Modal, Popconfirm, Segmented, Select, Switch, Tabs, Tag, Typography } from "antd";
import { DeleteOutlined, HistoryOutlined, PlayCircleOutlined, SettingOutlined, ThunderboltFilled } from "@ant-design/icons";
import { api, type Agent, type Trigger, type TriggerInput, type TriggerWhen } from "../lib/api";
import { clockTime, relTime } from "../lib/format";
import { MONO } from "../theme";
import { NODE_MODAL_WIDTH } from "../lib/nodeLayout";
import { WHEN_ICON, triggerSummary } from "./Board";
import ProjectHistory from "./ProjectHistory";

export const CRON_PRESETS = [
  { label: "Every 10 min", expr: "*/10 * * * *" },
  { label: "Hourly", expr: "0 * * * *" },
  { label: "Weekdays 9:00", expr: "0 9 * * 1-5" },
  { label: "Daily 18:00", expr: "0 18 * * *" },
  { label: "Midnight", expr: "0 0 * * *" },
  { label: "Mondays 8:00", expr: "0 8 * * 1" },
];

const WHEN: { value: TriggerWhen; label: string; hint: string }[] = [
  { value: "after", label: "After a node", hint: "When the source node finishes: a Claude turn ends, a headless run ends, a shell job exits." },
  { value: "schedule", label: "Schedule", hint: "On a cron schedule." },
  { value: "watch", label: "Watch files", hint: "When files matching the pattern change (by anyone)." },
  { value: "inbox", label: "Inbox", hint: "When a new item arrives in the project's inbox." },
];

const FILE_TEXT = <> From the file's text: <code>{"{last_line}"}</code>, <code>{"{content}"}</code>.</>;

const PLACEHOLDERS: Record<TriggerWhen, React.ReactNode> = {
  after: <>With a pattern (one prompt per file): <code>{"{file}"}</code>, <code>{"{filename}"}</code>, <code>{"{last_line}"}</code>, <code>{"{content}"}</code>. Without: <code>{"{files}"}</code> (changed files). Also <code>{"{source}"}</code>, <code>{"{exit_code}"}</code> (shell jobs), <code>{"{folder}"}</code>, <code>{"{project}"}</code>.</>,
  schedule: <><code>{"{trigger}"}</code>, <code>{"{project}"}</code>, <code>{"{folder}"}</code>.</>,
  watch: <><code>{"{file}"}</code> absolute path, <code>{"{filename}"}</code>, <code>{"{folder}"}</code>, <code>{"{project}"}</code>.{FILE_TEXT}</>,
  inbox: <><code>{"{file}"}</code> the new item, <code>{"{filename}"}</code>, <code>{"{folder}"}</code>, <code>{"{project}"}</code>.{FILE_TEXT}</>,
};

interface Props {
  trigger?: Trigger;
  projectId: string;
  /** Agents and shells of the project. */
  nodes: Agent[];
  initial?: Partial<TriggerInput>;
  onClose: () => void;
  onSaved: () => void;
}

function NodeLabel({ node }: { node: Agent }) {
  return (
    <span style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
      <span className="swatch" style={{ background: node.color, width: 8, height: 8 }} />
      {node.name}
      <Typography.Text type="secondary" style={{ fontSize: 11 }}>{node.kind === "shell" ? (node.run === "job" ? "job" : "shell") : node.mode === "headless" ? "headless" : node.mode === "openrouter" ? `openrouter · ${node.output}` : "agent"}</Typography.Text>
    </span>
  );
}

export default function TriggerDialog({ trigger, projectId, nodes, initial, onClose, onSaved }: Props) {
  const { message } = App.useApp();
  const [form, setForm] = useState<TriggerInput>({
    project_id: projectId,
    name: trigger?.name ?? initial?.name ?? "",
    when: trigger?.when ?? initial?.when ?? "after",
    source_id: trigger?.source_id ?? initial?.source_id ?? null,
    target_ids: trigger?.target_ids ?? initial?.target_ids ?? [],
    pattern: trigger?.pattern ?? initial?.pattern ?? "",
    cron: trigger?.cron || initial?.cron || "0 9 * * 1-5",
    prompt: trigger?.prompt ?? initial?.prompt ?? "",
    enabled: trigger?.enabled ?? true,
    board_x: initial?.board_x,
    board_y: initial?.board_y,
  });
  const [saving, setSaving] = useState(false);
  const [tab, setTab] = useState<"main" | "history" | "config">("main");
  const [error, setError] = useState<string | null>(null);
  const set = <K extends keyof TriggerInput>(k: K, v: TriggerInput[K]) => setForm((f) => ({ ...f, [k]: v }));
  const options = nodes.map((n) => ({ value: n.id, label: <NodeLabel node={n} />, search: n.name }));
  const source = nodes.find((n) => n.id === form.source_id);
  const targets = nodes.filter((n) => form.target_ids.includes(n.id));
  const shellTargetsOnly = targets.length > 0 && targets.every((n) => n.kind === "shell");
  const openRouterTargets = targets.filter((n) => n.mode === "openrouter");

  // What the prompt would be right now, with the newest file matching the pattern.
  const [preview, setPreview] = useState<{ prompt: string; file: string | null; needs_file: boolean } | null>(null);
  useEffect(() => {
    if (!form.prompt.includes("{")) return setPreview(null);
    const t = setTimeout(() => {
      api.previewTrigger({ project_id: projectId, when: form.when, source_id: form.source_id ?? null, pattern: form.pattern, prompt: form.prompt })
        .then(setPreview).catch(() => setPreview(null));
    }, 400);
    return () => clearTimeout(t);
  }, [projectId, form.when, form.source_id, form.pattern, form.prompt]);

  async function submit() {
    setError(null);
    if (form.when === "after" && !form.source_id) return setError("Pick the node whose finishing fires the trigger");
    if (form.when === "watch" && !form.pattern.trim()) return setError("Enter the files to watch, e.g. docs/*.md");
    if (!form.target_ids.length) return setError("Pick at least one target node");
    setSaving(true);
    const payload = {
      ...form,
      name: form.name.trim(),
      pattern: form.pattern.trim(),
      cron: form.when === "schedule" ? form.cron.trim() : "",
      source_id: form.when === "after" ? form.source_id : null,
    };
    try {
      if (trigger) {
        const { project_id: _p, board_x: _x, board_y: _y, name, ...rest } = payload;
        await api.updateTrigger(trigger.id, name ? { ...rest, name } : rest); // empty name: keep
      } else {
        await api.createTrigger(payload); // empty name: the server derives one
      }
      onSaved();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setSaving(false);
    }
  }

  async function remove() {
    if (!trigger) return;
    await api.removeTrigger(trigger.id);
    onSaved();
  }

  async function runNow() {
    if (!trigger) return;
    try {
      await api.fireTrigger(trigger.id);
      message.success("Trigger fired");
      onSaved();
    } catch (e) {
      message.error((e as Error).message);
    }
  }

  const footer = (
        <Flex align="center" gap={8}>
          {trigger && tab === "config" && (
            <Popconfirm title="Delete this trigger?" description="Its folder in .agentsproject is removed." okText="Delete" okButtonProps={{ danger: true }} onConfirm={remove}>
              <Button type="text" danger icon={<DeleteOutlined />}>Delete</Button>
            </Popconfirm>
          )}
          {trigger && (
            <Button type="text" icon={<PlayCircleOutlined />} onClick={runNow} disabled={!trigger.enabled}>Run now</Button>
          )}
          <div style={{ flex: 1 }} />
          <Button onClick={onClose}>{trigger && tab !== "config" ? "Close" : "Cancel"}</Button>
          {(!trigger || tab === "config") && (
            <Button type="primary" loading={saving} onClick={submit}>{trigger ? "Save" : "Create trigger"}</Button>
          )}
        </Flex>
  );
  const formBody = (
      <Form layout="vertical" requiredMark={false} style={{ marginTop: trigger ? 4 : 18 }}>
        <div className="node-form-columns">
        <div>
        <Form.Item label="When" extra={WHEN.find((w) => w.value === form.when)!.hint} style={{ marginBottom: 16 }}>
          <Segmented<TriggerWhen> value={form.when} onChange={(v) => set("when", v)} options={WHEN.map(({ value, label }) => ({ value, label }))} />
        </Form.Item>

        {form.when === "after" && (
          <Flex gap={12}>
            <Form.Item label="Source node" style={{ flex: 1 }}>
              <Select value={form.source_id ?? undefined} placeholder="Node that finishes" options={options.filter((o) => !form.target_ids.includes(o.value))}
                onChange={(v) => set("source_id", v)} showSearch={{ optionFilterProp: "search" }} />
            </Form.Item>
            <Form.Item label="Only when files changed (optional)" style={{ flex: 1 }}
              extra={<>Glob relative to {source ? `${source.name}'s` : "the source's"} folder, e.g. <code>*.md</code>. Empty: on every finish.</>}>
              <Input style={{ fontFamily: MONO }} value={form.pattern} onChange={(e) => set("pattern", e.target.value)} placeholder="*.md" />
            </Form.Item>
          </Flex>
        )}

        {form.when === "schedule" && (
          <Form.Item label="Cron expression" extra={<>minute hour day-of-month month weekday, server-local time{trigger?.next_run ? <> · next {clockTime(trigger.next_run)} ({relTime(trigger.next_run)})</> : null}</>}>
            <Input style={{ fontFamily: MONO }} value={form.cron} onChange={(e) => set("cron", e.target.value)} placeholder="0 9 * * 1-5" />
            <Flex wrap gap={6} style={{ marginTop: 8 }}>
              {CRON_PRESETS.map((p) => (
                <Tag.CheckableTag key={p.expr} checked={form.cron === p.expr} onChange={() => set("cron", p.expr)}>{p.label}</Tag.CheckableTag>
              ))}
            </Flex>
          </Form.Item>
        )}

        {form.when === "watch" && (
          <Form.Item label="Files to watch" extra={<>Glob relative to the project folder, e.g. <code>docs/*.md</code> or <code>*.csv</code> (<code>*</code> also matches subfolders). One prompt per changed file.</>}>
            <Input style={{ fontFamily: MONO }} value={form.pattern} onChange={(e) => set("pattern", e.target.value)} placeholder="docs/*.md" />
          </Form.Item>
        )}

        {form.when === "inbox" && (
          <Form.Item label="Only items matching (optional)" extra="Glob on the item path. Empty: every new item. One prompt per item.">
            <Input style={{ fontFamily: MONO }} value={form.pattern} onChange={(e) => set("pattern", e.target.value)} placeholder="*.md" />
          </Form.Item>
        )}

        <Form.Item label="Targets" extra="Agents get the prompt; shell jobs run (with the values as AGENTS_* environment variables); shell services are started if they aren't running.">
          <Select mode="multiple" value={form.target_ids} placeholder="Nodes to run" options={options.filter((o) => o.value !== form.source_id)}
            onChange={(v) => set("target_ids", v)} showSearch={{ optionFilterProp: "search" }} />
        </Form.Item>

        <Flex gap={12} align="flex-end">
          <Form.Item label="Name" style={{ flex: 1, marginBottom: 0 }} extra={trigger ? <>Folder <code>.agentsproject/{trigger.slug}</code></> : "Empty: named after source and target."}>
            <Input maxLength={60} value={form.name} onChange={(e) => set("name", e.target.value)} placeholder="e.g. test after build" />
          </Form.Item>
          <Form.Item style={{ marginBottom: 22 }}>
            <Flex align="center" gap={8}>
              <Switch size="small" checked={form.enabled} onChange={(v) => set("enabled", v)} /> Enabled
            </Flex>
          </Form.Item>
        </Flex>
        </div>
        <div>
        {!shellTargetsOnly && (
          <Form.Item
            label="Prompt for the targets (optional)"
            extra={<>
              Empty: each target runs its own prompt.md. Set it to hand the targets a prompt built from what happened,
              e.g. <code>{"{last_line}"}</code> of the file the source wrote.
              {openRouterTargets.length > 0 && <> For OpenRouter targets this is the user prompt, next to their system prompt.</>}
              {" "}Placeholders: {PLACEHOLDERS[form.when]}
            </>}
          >
            <Input.TextArea autoSize={{ minRows: 2, maxRows: 12 }} style={{ fontFamily: MONO, fontSize: 13 }} value={form.prompt}
              onChange={(e) => set("prompt", e.target.value)} placeholder={targets.length === 1 ? `Empty: ${targets[0].name} runs its own prompt.md` : "Empty: each target runs its own prompt.md"} />
            {preview && (
              <div className="trigger-preview">
                <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                  {preview.file ? <>Now, with <code>{preview.file.split("/").pop()}</code>:</> : preview.needs_file ? "No matching file yet; the placeholders are filled when the trigger fires." : "Now:"}
                </Typography.Text>
                <pre className="trigger-prompt">{preview.prompt || "(empty)"}</pre>
              </div>
            )}
          </Form.Item>
        )}

        </div>
        </div>

        {error && <Alert type="error" showIcon title={error} style={{ marginTop: 16 }} />}
      </Form>
  );

  if (!trigger) {
    return (
      <Modal open width={NODE_MODAL_WIDTH} onCancel={onClose} destroyOnHidden
        title={<Flex align="center" gap={8}><ThunderboltFilled style={{ color: "#ffb84d" }} /> New trigger</Flex>}
        footer={footer}
      >
        {formBody}
      </Modal>
    );
  }

  const Icon = WHEN_ICON[trigger.when];
  const nodeById = new Map(nodes.map((n) => [n.id, n]));
  const savedSource = trigger.source_id ? nodeById.get(trigger.source_id) : undefined;
  const savedTargets = trigger.target_ids.map((id) => nodeById.get(id)).filter((n): n is Agent => !!n);
  const main = (
    <div className="trigger-main">
      <Descriptions
        column={1}
        size="small"
        styles={{ label: { width: 130, color: "#8a93a6" } }}
        items={[
          {
            key: "when",
            label: "When",
            children: (
              <Flex align="center" gap={8}>
                <Icon style={{ color: trigger.color || "#ffb84d" }} />
                {WHEN.find((w) => w.value === trigger.when)!.label}
                <Typography.Text type="secondary" className="mono" style={{ fontSize: 12 }}>{triggerSummary(trigger)}</Typography.Text>
                {!trigger.enabled && <Tag>disabled</Tag>}
              </Flex>
            ),
          },
          ...(trigger.when === "after"
            ? [{ key: "source", label: "Source", children: savedSource ? <NodeLabel node={savedSource} /> : <Typography.Text type="warning">none</Typography.Text> }]
            : []),
          ...(trigger.when === "schedule"
            ? [{ key: "next", label: "Next run", children: trigger.next_run ? <>{clockTime(trigger.next_run)} <Typography.Text type="secondary">({relTime(trigger.next_run)})</Typography.Text></> : "–" }]
            : []),
          {
            key: "targets",
            label: "Targets",
            children: savedTargets.length ? <Flex wrap gap={12}>{savedTargets.map((n) => <NodeLabel key={n.id} node={n} />)}</Flex> : <Typography.Text type="warning">none</Typography.Text>,
          },
          {
            key: "runs",
            label: "Runs",
            children: trigger.prompt.trim() ? (
              <>
                <Typography.Text type="warning" style={{ fontSize: 12 }}>Prompt trigger: the targets get this instead of their own prompt.md (OpenRouter targets as user prompt, with their system prompt)</Typography.Text>
                <pre className="trigger-prompt" style={{ marginTop: 6 }}>{trigger.prompt}</pre>
              </>
            ) : (
              <Typography.Text type="secondary">Each target with its own prompt.md</Typography.Text>
            ),
          },
          { key: "folder", label: "Folder", children: <code>.agentsproject/{trigger.slug}</code> },
        ]}
      />
        {trigger?.last_fired && (
          <Alert
            style={{ marginTop: 16 }}
            type={/^(sent|queued|started)/.test(trigger.last_fired.result) ? "info" : "warning"}
            showIcon
            title={<span>Last fired {relTime(trigger.last_fired.at)}{trigger.last_fired.file && <> for <code>{trigger.last_fired.file}</code></>}: {trigger.last_fired.result}</span>}
          />
        )}
    </div>
  );

  return (
    <Modal open width={NODE_MODAL_WIDTH} onCancel={onClose} destroyOnHidden
      title={<Flex align="center" gap={8}><ThunderboltFilled style={{ color: "#ffb84d" }} /> Trigger {trigger.name}</Flex>}
      footer={footer}
      styles={{ body: { padding: 0 } }}
    >
      <Tabs
        className="node-tabs trigger-tabs"
        size="small"
        activeKey={tab}
        onChange={(k) => setTab(k as typeof tab)}
        items={[
          { key: "main", label: <span><ThunderboltFilled /> Main</span> },
          { key: "history", label: <span><HistoryOutlined /> History</span> },
          { key: "config", label: <span><SettingOutlined /> Configuration</span> },
        ]}
      />
      {/* one fixed-height body for every tab, so switching never resizes the dialog */}
      <div className="trigger-body">
        {tab === "main" ? main : tab === "history" ? (
          <ProjectHistory projectId={projectId} agents={nodes} triggers={[trigger]} nodeId={trigger.id} />
        ) : (
          <div className="trigger-config">{formBody}</div>
        )}
      </div>
    </Modal>
  );
}
