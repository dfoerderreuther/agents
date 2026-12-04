import { useState } from "react";
import { Alert, Button, Flex, Form, Input, Modal, Popconfirm, Segmented, Switch } from "antd";
import { ArrowRightOutlined, DeleteOutlined, ThunderboltFilled } from "@ant-design/icons";
import { api, type Agent, type Trigger } from "../lib/api";
import { relTime } from "../lib/format";
import { MONO } from "../theme";

const FILE_PROMPT = "{source} finished a new file: {file}\nPlease pick it up and continue with it.";
const TURN_PROMPT = "{source} just finished a change in {folder}.\nChanged files:\n{files}\n\nPlease continue with your part.";

type Mode = "file" | "turn";

interface Props {
  trigger?: Trigger;
  source: Agent;
  target: Agent;
  onClose: () => void;
  onSaved: () => void;
}

function AgentChip({ agent }: { agent: Agent }) {
  return (
    <span style={{ display: "inline-flex", alignItems: "center", gap: 8, padding: "4px 10px", borderRadius: 8, background: "#161a22", border: "1px solid #252b37" }}>
      <span className="agent-bar" style={{ background: agent.color, height: 16, width: 4 }} />
      <span style={{ fontWeight: 600 }}>{agent.name}</span>
    </span>
  );
}

export default function TriggerDialog({ trigger, source, target, onClose, onSaved }: Props) {
  const [mode, setMode] = useState<Mode>(trigger && !trigger.pattern ? "turn" : "file");
  const [pattern, setPattern] = useState(trigger?.pattern || "*.md");
  const [prompt, setPrompt] = useState(trigger?.prompt ?? FILE_PROMPT);

  function switchMode(next: Mode) {
    setMode(next);
    // Swap the default prompt along, unless it was edited.
    if (prompt === FILE_PROMPT || prompt === TURN_PROMPT) setPrompt(next === "file" ? FILE_PROMPT : TURN_PROMPT);
  }
  const [enabled, setEnabled] = useState(trigger?.enabled ?? true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit() {
    setSaving(true);
    setError(null);
    if (mode === "file" && !pattern.trim()) {
      setSaving(false);
      return setError("Enter a file pattern, or trigger on every finished turn");
    }
    const data = { pattern: mode === "file" ? pattern.trim() : "", prompt, enabled };
    try {
      if (trigger) await api.updateTrigger(trigger.id, data);
      else await api.createTrigger({ ...data, source_id: source.id, target_id: target.id });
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

  return (
    <Modal
      open
      width={600}
      onCancel={onClose}
      destroyOnHidden
      title={<Flex align="center" gap={8}><ThunderboltFilled style={{ color: source.color }} /> {trigger ? "Edit trigger" : "New trigger"}</Flex>}
      footer={
        <Flex align="center" gap={8}>
          {trigger && (
            <Popconfirm title="Remove this trigger?" okText="Remove" okButtonProps={{ danger: true }} onConfirm={remove}>
              <Button type="text" danger icon={<DeleteOutlined />}>Remove</Button>
            </Popconfirm>
          )}
          <div style={{ flex: 1 }} />
          <Button onClick={onClose}>Cancel</Button>
          <Button type="primary" loading={saving} onClick={submit}>{trigger ? "Save" : "Create trigger"}</Button>
        </Flex>
      }
    >
      <Flex align="center" gap={12} wrap style={{ margin: "18px 0 22px" }}>
        <AgentChip agent={source} />
        <ArrowRightOutlined style={{ color: "#5d6576" }} />
        <AgentChip agent={target} />
      </Flex>

      <Form layout="vertical" requiredMark={false}>
        <Form.Item label={`When ${source.name} finishes a turn…`} style={{ marginBottom: mode === "file" ? 12 : 24 }}>
          <Segmented
            value={mode}
            onChange={(v) => switchMode(v as Mode)}
            options={[
              { value: "file", label: "…and files matching a pattern changed" },
              { value: "turn", label: "…always" },
            ]}
          />
        </Form.Item>

        {mode === "file" && (
          <Form.Item
            label="File pattern"
            extra={<>Glob, relative to {source.name}'s folder. <code>*</code> also matches subfolders, e.g. <code>*.md</code>, <code>reports/*.md</code>. One prompt per file.</>}
          >
            <Input style={{ fontFamily: MONO }} value={pattern} onChange={(e) => setPattern(e.target.value)} placeholder="*.md" />
          </Form.Item>
        )}

        <Form.Item
          label={`…send this prompt to ${target.name}`}
          extra={mode === "file"
            ? <>Placeholders: <code>{"{file}"}</code> absolute path of the original file, <code>{"{filename}"}</code>, <code>{"{folder}"}</code> {source.name}'s folder, <code>{"{source}"}</code>.</>
            : <>Placeholders: <code>{"{files}"}</code> files changed during the turn (or "(none)"), <code>{"{folder}"}</code> {source.name}'s folder, <code>{"{source}"}</code>.</>}
        >
          <Input.TextArea autoSize={{ minRows: 3, maxRows: 10 }} style={{ fontFamily: MONO, fontSize: 13 }} value={prompt} onChange={(e) => setPrompt(e.target.value)} />
        </Form.Item>

        <Flex vertical gap={12}>
          <Flex align="center" gap={12}>
            <Switch size="small" checked={enabled} onChange={setEnabled} />
            <span>Enabled</span>
          </Flex>
        </Flex>

        {trigger?.last_fired && (
          <Alert
            style={{ marginTop: 18 }}
            type={trigger.last_fired.result === "sent" || trigger.last_fired.result === "queued" ? "info" : "warning"}
            showIcon
            title={<span>Last fired {relTime(trigger.last_fired.at)}{trigger.last_fired.file && <> for <code>{trigger.last_fired.file}</code></>}: {trigger.last_fired.result}</span>}
          />
        )}
        {error && <Alert type="error" showIcon title={error} style={{ marginTop: 16 }} />}
      </Form>
    </Modal>
  );
}
