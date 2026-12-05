import { useState } from "react";
import { Alert, Button, ColorPicker, Divider, Flex, Form, Input, Modal, Popconfirm, Typography } from "antd";
import { DeleteOutlined, FolderOpenOutlined, LockOutlined, MinusCircleOutlined, PlusOutlined } from "@ant-design/icons";
import { api, type InboxConfig, type Project, type ProjectInput } from "../lib/api";
import { SWATCHES, shortPath } from "../lib/format";
import { MONO } from "../theme";
import FolderPicker from "./FolderPicker";

interface Props {
  project?: Project;
  fsRoot: string;
  /** Render in place (project Settings tab) instead of a dialog. */
  inline?: boolean;
  onClose: () => void;
  onSaved: (project: Project | null) => void;
}

export default function ProjectDialog({ project, fsRoot, inline = false, onClose, onSaved }: Props) {
  const [form, setForm] = useState<ProjectInput>({
    name: project?.name ?? "",
    color: project?.color ?? SWATCHES[Math.floor(Math.random() * SWATCHES.length)],
    folder: project?.folder ?? "",
    description: project?.description ?? "",
  });
  const [picking, setPicking] = useState(!project);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const set = <K extends keyof ProjectInput>(k: K, v: ProjectInput[K]) => setForm((f) => ({ ...f, [k]: v }));
  const folderLocked = !!project;
  const [inbox, setInbox] = useState<InboxConfig>(project?.inbox ?? { folder: "inbox/open", actions: [] });

  async function submit() {
    if (!form.name.trim()) return setError("Give the project a name");
    if (!form.folder) return setError("Pick a project folder");
    setSaving(true);
    setError(null);
    const description = form.description?.trim() || null;
    try {
      if (project) {
        const actions = inbox.actions.map((a) => ({ name: a.name.trim(), folder: a.folder.trim() })).filter((a) => a.name || a.folder);
        onSaved(await api.updateProject(project.id, { name: form.name, color: form.color, description, inbox: { folder: inbox.folder.trim(), actions } }));
      } else {
        onSaved(await api.createProject({ ...form, description }));
      }
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSaving(false);
    }
  }

  async function remove() {
    if (!project) return;
    try {
      await api.removeProject(project.id);
      onSaved(null);
    } catch (err) {
      setError((err as Error).message);
    }
  }

  const footer = (
        <Flex align="center" gap={8}>
          {project && (
            <Popconfirm
              title="Remove this project from the app?"
              description={<div style={{ maxWidth: 300 }}>Its sessions are stopped. The folder stays on disk, including <code>.agentsproject</code>: adding the folder again brings the project back with all its nodes.</div>}
              okText="Remove"
              okButtonProps={{ danger: true }}
              onConfirm={remove}
            >
              <Button type="text" danger icon={<DeleteOutlined />}>Remove</Button>
            </Popconfirm>
          )}
          <div style={{ flex: 1 }} />
          {!inline && <Button onClick={onClose}>Cancel</Button>}
          <Button type="primary" loading={saving} onClick={submit}>{project ? "Save" : "Create project"}</Button>
        </Flex>
  );
  const body = (
      <Form layout="vertical" requiredMark={false} style={{ marginTop: 18 }}>
        <Flex gap={12} align="flex-end">
          <Form.Item label="Name" style={{ flex: 1 }}>
            <Input autoFocus={!inline} maxLength={80} placeholder="e.g. Website relaunch" value={form.name} onChange={(e) => set("name", e.target.value)} />
          </Form.Item>
          <Form.Item label="Color">
            <ColorPicker value={form.color} disabledAlpha presets={[{ label: "Palette", colors: SWATCHES, defaultOpen: true }]}
              onChange={(c) => set("color", c.toHexString())} />
          </Form.Item>
        </Flex>

        <Form.Item
          label="Project folder"
          extra={folderLocked
            ? <>The configuration lives in <code>.agentsproject</code> inside this folder.</>
            : <>Configuration goes to <code>.agentsproject</code> in this folder. A folder that already has one (e.g. a cloned repository) is opened with its nodes.</>}
        >
          {picking && !folderLocked ? (
            <FolderPicker start={form.folder || undefined} onPick={(p) => { set("folder", p); setPicking(false); }} onCancel={() => setPicking(false)} />
          ) : (
            <Button block disabled={folderLocked} icon={folderLocked ? <LockOutlined /> : <FolderOpenOutlined />} onClick={() => setPicking(true)}
              style={{ justifyContent: "flex-start", fontFamily: MONO, fontSize: 13 }}>
              {form.folder ? shortPath(form.folder, fsRoot) : "Select or create a folder…"}
            </Button>
          )}
        </Form.Item>

        <Form.Item label="Description" style={{ marginBottom: 0 }}>
          <Input.TextArea autoSize={{ minRows: 3, maxRows: 8 }} placeholder="What is this project about?" value={form.description ?? ""}
            onChange={(e) => set("description", e.target.value)} />
        </Form.Item>
        {project && (
          <>
            <Divider titlePlacement="start" style={{ fontSize: 13 }}>Inbox</Divider>
            <Form.Item label="Inbox folder" extra="Agents or scripts put documents to review here (relative to the project folder).">
              <Input style={{ fontFamily: MONO }} value={inbox.folder} onChange={(e) => setInbox({ ...inbox, folder: e.target.value })} placeholder="inbox/open" />
            </Form.Item>
            <Form.Item label="Inbox actions" style={{ marginBottom: 0 }} extra="Each action is a button in the inbox that moves the item to its folder. The first one is the main action.">
              <Flex vertical gap={8}>
                {inbox.actions.map((a, i) => (
                  <Flex key={i} gap={8} align="center">
                    <Input style={{ width: 150 }} maxLength={40} placeholder="Approve" value={a.name}
                      onChange={(e) => setInbox({ ...inbox, actions: inbox.actions.map((x, j) => (j === i ? { ...x, name: e.target.value } : x)) })} />
                    <Typography.Text type="secondary">→</Typography.Text>
                    <Input style={{ flex: 1, fontFamily: MONO }} placeholder="inbox/approved" value={a.folder}
                      onChange={(e) => setInbox({ ...inbox, actions: inbox.actions.map((x, j) => (j === i ? { ...x, folder: e.target.value } : x)) })} />
                    <Button type="text" icon={<MinusCircleOutlined />} onClick={() => setInbox({ ...inbox, actions: inbox.actions.filter((_, j) => j !== i) })} />
                  </Flex>
                ))}
                <Button type="dashed" icon={<PlusOutlined />} disabled={inbox.actions.length >= 12}
                  onClick={() => setInbox({ ...inbox, actions: [...inbox.actions, { name: "", folder: "" }] })}>
                  Add action
                </Button>
              </Flex>
            </Form.Item>
          </>
        )}
        {!project && (
          <Typography.Paragraph type="secondary" style={{ fontSize: 12, marginTop: 12, marginBottom: 0 }}>
            Tip: use "New folder" in the picker to start a fresh project directory.
          </Typography.Paragraph>
        )}
        {error && <Alert type="error" showIcon title={error} style={{ marginTop: 16 }} />}
      </Form>
  );

  if (inline) {
    return (
      <div className="project-settings">
        <div className="project-settings-body">{body}</div>
        <div className="node-config-foot">{footer}</div>
      </div>
    );
  }
  return (
    <Modal
      open
      width={600}
      onCancel={onClose}
      destroyOnHidden
      title={
        <Flex align="center" gap={10}>
          <span className="swatch" style={{ background: form.color, width: 14, height: 14, borderRadius: 4 }} />
          {project ? "Project settings" : "New project"}
        </Flex>
      }
      footer={footer}
    >
      {body}
    </Modal>
  );
}
