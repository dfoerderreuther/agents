import { useState } from "react";
import { Alert, Button, ColorPicker, Flex, Form, Input, Modal, Popconfirm, Tooltip, Typography } from "antd";
import { DeleteOutlined, FolderOpenOutlined, LockOutlined } from "@ant-design/icons";
import { api, type Project, type ProjectInput } from "../lib/api";
import { SWATCHES, shortPath } from "../lib/format";
import { MONO } from "../theme";
import FolderPicker from "./FolderPicker";

interface Props {
  project?: Project;
  agentCount: number;
  fsRoot: string;
  onClose: () => void;
  onSaved: (project: Project | null) => void;
}

export default function ProjectDialog({ project, agentCount, fsRoot, onClose, onSaved }: Props) {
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
  const folderLocked = !!project && agentCount > 0;

  async function submit() {
    if (!form.name.trim()) return setError("Give the project a name");
    if (!form.folder) return setError("Pick a project folder");
    setSaving(true);
    setError(null);
    const payload = { ...form, description: form.description?.trim() || null };
    try {
      onSaved(project ? await api.updateProject(project.id, payload) : await api.createProject(payload));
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
      footer={
        <Flex align="center" gap={8}>
          {project &&
            (agentCount > 0 ? (
              <Tooltip title={`Delete or move its ${agentCount} agent${agentCount > 1 ? "s" : ""} first`}>
                <Button type="text" danger disabled icon={<DeleteOutlined />}>Delete</Button>
              </Tooltip>
            ) : (
              <Popconfirm title="Delete this project?" description="The folder and its files stay on disk." okText="Delete" okButtonProps={{ danger: true }} onConfirm={remove}>
                <Button type="text" danger icon={<DeleteOutlined />}>Delete</Button>
              </Popconfirm>
            ))}
          <div style={{ flex: 1 }} />
          <Button onClick={onClose}>Cancel</Button>
          <Button type="primary" loading={saving} onClick={submit}>{project ? "Save" : "Create project"}</Button>
        </Flex>
      }
    >
      <Form layout="vertical" requiredMark={false} style={{ marginTop: 18 }}>
        <Flex gap={12} align="flex-end">
          <Form.Item label="Name" style={{ flex: 1 }}>
            <Input autoFocus maxLength={80} placeholder="e.g. Website relaunch" value={form.name} onChange={(e) => set("name", e.target.value)} />
          </Form.Item>
          <Form.Item label="Color">
            <ColorPicker value={form.color} disabledAlpha presets={[{ label: "Palette", colors: SWATCHES, defaultOpen: true }]}
              onChange={(c) => set("color", c.toHexString())} />
          </Form.Item>
        </Flex>

        <Form.Item
          label="Project folder"
          extra={folderLocked ? "The folder can't change while the project has agents." : "Each agent of this project gets its own subfolder here."}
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
        {!project && (
          <Typography.Paragraph type="secondary" style={{ fontSize: 12, marginTop: 12, marginBottom: 0 }}>
            Tip: use "New folder" in the picker to start a fresh project directory.
          </Typography.Paragraph>
        )}
        {error && <Alert type="error" showIcon title={error} style={{ marginTop: 16 }} />}
      </Form>
    </Modal>
  );
}
