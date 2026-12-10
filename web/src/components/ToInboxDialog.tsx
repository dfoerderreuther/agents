import { useState } from "react";
import { Alert, Button, Flex, Form, Input, Modal, Popconfirm, Select, Switch, Typography } from "antd";
import { DeleteOutlined, InboxOutlined } from "@ant-design/icons";
import { api, type Agent, type InboxAction, type Trigger } from "../lib/api";
import { ActionsEditor } from "./ProjectDialog";
import { MONO } from "../theme";
import { NODE_MODAL_WIDTH } from "../lib/nodeLayout";

export const TO_INBOX_COLOR = "#c8f560";

interface Props {
  /** Edit this node; otherwise create one. */
  trigger?: Trigger;
  projectId: string;
  /** Runnable nodes of the project (possible sources). */
  nodes: Agent[];
  initial?: { source_id?: string; board_x?: number; board_y?: number };
  onClose: () => void;
  onSaved: () => void;
}

const DEFAULT_ACTIONS: InboxAction[] = [
  { name: "Approve", folder: "inbox/approved" },
  { name: "Reject", folder: "inbox/rejected" },
];

/** A "To inbox" node: after its source finishes, the documents it wrote become inbox items of one type. */
export default function ToInboxDialog({ trigger, projectId, nodes, initial, onClose, onSaved }: Props) {
  const [name, setName] = useState(trigger?.name ?? "");
  const [sourceId, setSourceId] = useState<string | null>(trigger?.source_id ?? initial?.source_id ?? null);
  const [pattern, setPattern] = useState(trigger?.pattern ?? "*.md");
  const [type, setType] = useState(trigger?.to_inbox?.type ?? "");
  const [actions, setActions] = useState<InboxAction[]>(trigger?.to_inbox?.actions ?? DEFAULT_ACTIONS);
  const [enabled, setEnabled] = useState(trigger?.enabled ?? true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const source = nodes.find((n) => n.id === sourceId);

  async function save() {
    setSaving(true);
    setError(null);
    const to_inbox = {
      type: type.trim(),
      actions: actions.filter((a) => a.name.trim() || a.folder.trim()).map((a) => ({ name: a.name.trim(), folder: a.folder.trim() })),
    };
    try {
      if (trigger) {
        await api.updateTrigger(trigger.id, { name: name.trim() || `To inbox: ${to_inbox.type}`, source_id: sourceId, pattern: pattern.trim(), to_inbox, enabled });
      } else {
        await api.createTrigger({
          project_id: projectId,
          name: name.trim(),
          when: "after",
          source_id: sourceId,
          target_ids: [],
          pattern: pattern.trim(),
          cron: "",
          prompt: "",
          enabled,
          to_inbox,
          board_x: initial?.board_x,
          board_y: initial?.board_y,
        });
      }
      onSaved();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setSaving(false);
    }
  }

  return (
    <Modal
      open
      width={NODE_MODAL_WIDTH}
      onCancel={onClose}
      destroyOnHidden
      title={
        <Flex align="center" gap={10}>
          <InboxOutlined style={{ color: TO_INBOX_COLOR }} />
          {trigger ? trigger.name : "New To inbox"}
        </Flex>
      }
      footer={
        <Flex gap={8} align="center">
          {trigger && (
            <Popconfirm
              title="Delete this To inbox node?"
              description="Items it already filed stay in the inbox."
              okText="Delete"
              okButtonProps={{ danger: true }}
              onConfirm={async () => {
                await api.removeTrigger(trigger.id);
                onSaved();
              }}
            >
              <Button type="text" danger icon={<DeleteOutlined />}>Delete</Button>
            </Popconfirm>
          )}
          <div style={{ flex: 1 }} />
          <Button onClick={onClose}>Cancel</Button>
          <Button type="primary" loading={saving} disabled={!sourceId || !type.trim() || !pattern.trim()} onClick={save}>
            {trigger ? "Save" : "Create"}
          </Button>
        </Flex>
      }
    >
      <Typography.Paragraph type="secondary" style={{ marginTop: 4 }}>
        When the source node finishes, the documents it wrote go into the project inbox for a person to review. This is an
        end node: what happens next is up to the actions below.
      </Typography.Paragraph>
      <Form layout="vertical" requiredMark={false} className="node-form-columns">
        <div>
        <Form.Item label="Source node" required>
          <Select
            value={sourceId ?? undefined}
            placeholder="The node whose documents go to the inbox"
            onChange={setSourceId}
            options={nodes.map((n) => ({ value: n.id, label: n.name }))}
            showSearch={{ optionFilterProp: "label" }}
          />
        </Form.Item>
        <Form.Item
          label="Files"
          required
          extra={
            <>
              Files the source run created, changed or moved in that match this pattern, relative to{" "}
              {source ? <code>{source.workdir === "." ? "the project folder" : `./${source.workdir}`}</code> : "the source's folder"}.
              <b> Each matching file becomes its own inbox item</b>, so a run that writes three reports adds three items.
              Give the pattern a folder (like <code>out/*.md</code>) to look only there; <code>*.md</code> matches at any depth.
            </>
          }
        >
          <Input style={{ fontFamily: MONO }} value={pattern} onChange={(e) => setPattern(e.target.value)} placeholder="*.md" />
        </Form.Item>
        <Form.Item
          label="Item type"
          required
          extra="Shown on the item in the inbox and used to filter it. One To inbox node per type in a project."
        >
          <Input maxLength={40} value={type} onChange={(e) => setType(e.target.value)} placeholder="change-request" />
        </Form.Item>
        <Form.Item label="Name" extra={`Optional; default "To inbox: ${type.trim() || "<type>"}".`}>
          <Input maxLength={60} value={name} onChange={(e) => setName(e.target.value)} placeholder={`To inbox: ${type.trim() || "change-request"}`} />
        </Form.Item>
        <Form.Item label="Active" style={{ marginBottom: 0 }}>
          <Switch checked={enabled} onChange={setEnabled} />
        </Form.Item>
        </div>
        <div>
          <Form.Item
            label="Actions"
            extra="Buttons on the item in the inbox; each moves the file to its folder (the first is the main one). To start follow-up work, watch that folder with a trigger."
          >
            <ActionsEditor actions={actions} onChange={setActions} />
          </Form.Item>
        </div>
      </Form>
      {error && <Alert type="error" showIcon title={error} style={{ marginTop: 16 }} />}
    </Modal>
  );
}
