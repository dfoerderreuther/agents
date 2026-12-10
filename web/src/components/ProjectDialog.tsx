import { useEffect, useRef, useState } from "react";
import { Alert, Button, ColorPicker, Divider, Flex, Form, Input, InputNumber, Modal, Popconfirm, Segmented, Space, Typography } from "antd";
import { DeleteOutlined, FolderOpenOutlined, GithubOutlined, LockOutlined, MinusCircleOutlined, PlusOutlined, RocketOutlined } from "@ant-design/icons";
import { api, type InboxAction, type InboxConfig, type Kickstart, type Project, type ProjectInput } from "../lib/api";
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
  const [maxRuntime, setMaxRuntime] = useState<number>(project?.max_runtime ?? 10);
  const [shutdownTimeout, setShutdownTimeout] = useState<number>(project?.shutdown_timeout ?? 10);
  const [inbox, setInbox] = useState<InboxConfig>(project?.inbox ?? { folder: "inbox/open", actions: [] });
  // New projects: start empty, or with a kick start (e.g. clone a GitHub repository and let the assistant set it up)
  const [kickstarts, setKickstarts] = useState<Kickstart[]>([]);
  const [start, setStart] = useState("empty");
  const [params, setParams] = useState<Record<string, string>>({});
  const [sub, setSub] = useState(""); // kick start: new subfolder of the picked folder
  const kick = kickstarts.find((k) => k.id === start) ?? null;
  const lastRepo = useRef("");
  useEffect(() => {
    if (!project) api.kickstarts().then((r) => setKickstarts(r.kickstarts)).catch(() => {});
  }, [project]);
  useEffect(() => {
    // GitHub: name the project and its folder after the repository
    const m = (params.url ?? "").trim().match(/github\.com[/:][^/]+\/([^/?#]+?)(?:\.git)?(?:[/?#].*)?$/);
    if (start === "github" && m) {
      setSub((cur) => (cur && cur !== lastRepo.current ? cur : m[1]));
      if (!form.name.trim() || form.name === lastRepo.current) set("name", m[1]);
      lastRepo.current = m[1];
    }
  }, [params.url, start]);

  async function submit() {
    if (!form.name.trim()) return setError("Give the project a name");
    if (!form.folder) return setError(kick ? "Pick where the project folder goes" : "Pick a project folder");
    if (kick) {
      for (const f of kick.fields) if (!params[f.name]?.trim()) return setError(`Enter the ${f.label.toLowerCase()}`);
      if (!/^[^/\\]+$/.test(sub.trim()) || sub.trim() === "." || sub.trim() === "..") return setError("Enter a name for the new project folder");
    }
    setSaving(true);
    setError(null);
    const description = form.description?.trim() || null;
    try {
      if (project) {
        const clean = (as: InboxAction[]) => as.map((a) => ({ name: a.name.trim(), folder: a.folder.trim() })).filter((a) => a.name || a.folder);
        const types = (inbox.types ?? [])
          .map((t) => ({ name: t.name.trim(), pattern: t.pattern.trim(), actions: clean(t.actions) }))
          .filter((t) => t.name || t.pattern || t.actions.length);
        onSaved(await api.updateProject(project.id, {
          name: form.name, color: form.color, description, inbox: { folder: inbox.folder.trim(), actions: clean(inbox.actions), types },
          max_runtime: maxRuntime,
          shutdown_timeout: shutdownTimeout,
        }));
      } else {
        if (kick) {
          localStorage.setItem("agents.assistant", "open"); // the assistant takes over in the new project
          const folder = `${form.folder.replace(/\/+$/, "")}/${sub.trim()}`;
          onSaved(await api.createProject({ ...form, folder, description, kickstart: { type: kick.id, params } }));
        } else {
          onSaved(await api.createProject({ ...form, description }));
        }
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
          <Button type="primary" loading={saving} onClick={submit}>{project ? "Save" : saving && kick ? "Cloning…" : kick ? "Clone and kick start" : "Create project"}</Button>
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

        {!project && kickstarts.length > 0 && (
          <Form.Item label="Start" extra={kick ? <><RocketOutlined /> Project kick start: {kick.description}</> : "An empty or existing folder."}>
            <Segmented
              value={start}
              onChange={(v) => setStart(String(v))}
              options={[
                { value: "empty", label: "Folder" },
                ...kickstarts.map((k) => ({ value: k.id, label: <span>{k.id === "github" ? <GithubOutlined /> : <RocketOutlined />} {k.title}</span> })),
              ]}
            />
          </Form.Item>
        )}
        {kick?.fields.map((f) => (
          <Form.Item key={f.name} label={f.label}>
            <Input style={{ fontFamily: MONO, fontSize: 13 }} placeholder={f.placeholder} value={params[f.name] ?? ""}
              onChange={(e) => setParams({ ...params, [f.name]: e.target.value })} />
          </Form.Item>
        ))}

        <Form.Item
          label={kick ? "Clone into" : "Project folder"}
          extra={kick
            ? <>A new folder inside the picked one. Private repositories need git access on the server.</>
            : folderLocked
            ? <>The configuration lives in <code>.agentsproject</code> inside this folder.</>
            : <>Configuration goes to <code>.agentsproject</code> in this folder. A folder that already has one (e.g. a cloned repository) is opened with its nodes.</>}
        >
          {picking && !folderLocked ? (
            <FolderPicker start={form.folder || undefined} onPick={(p) => { set("folder", p); setPicking(false); }} onCancel={() => setPicking(false)} />
          ) : (
            <Button block disabled={folderLocked} icon={folderLocked ? <LockOutlined /> : <FolderOpenOutlined />} onClick={() => setPicking(true)}
              style={{ justifyContent: "flex-start", fontFamily: MONO, fontSize: 13 }}>
              {form.folder ? shortPath(form.folder, fsRoot) : kick ? "Select where the project folder goes…" : "Select or create a folder…"}
            </Button>
          )}
          {kick && !picking && (
            <Space.Compact block style={{ marginTop: 8 }}>
              <Space.Addon><span className="mono" style={{ fontSize: 12 }}>{form.folder ? `${shortPath(form.folder, fsRoot)}/` : "…/"}</span></Space.Addon>
              <Input style={{ fontFamily: MONO, fontSize: 13 }} placeholder="folder name" value={sub} onChange={(e) => setSub(e.target.value)} />
            </Space.Compact>
          )}
        </Form.Item>

        <Form.Item label="Description" style={{ marginBottom: 0 }}>
          <Input.TextArea autoSize={{ minRows: 3, maxRows: 8 }} placeholder="What is this project about?" value={form.description ?? ""}
            onChange={(e) => set("description", e.target.value)} />
        </Form.Item>
        {project && (
          <>
            <Divider titlePlacement="start" style={{ fontSize: 13 }}>Shutdown</Divider>
            <Form.Item
              label="Shutdown command timeout"
              extra="Applies to each shell on Pause, Stop, Restart and server shutdown. Remaining managed processes are terminated after the command finishes or times out."
            >
              <Space.Compact>
                <InputNumber min={1} max={1440} value={shutdownTimeout} onChange={(v) => setShutdownTimeout(Number(v) || 10)} style={{ width: 100 }} />
                <Space.Addon>seconds</Space.Addon>
              </Space.Compact>
            </Form.Item>
            <Divider titlePlacement="start" style={{ fontSize: 13 }}>Health check</Divider>
            <Form.Item
              label="Warn when a run takes longer than"
              extra="Only a warning: the node is marked, you get a notification (Settings → Notifications) and its history gets a line. Nothing is stopped. Shell services are not checked. Triggers whose follow-up doesn't start are flagged too."
            >
              <Space.Compact>
                <InputNumber min={1} max={1440} value={maxRuntime} onChange={(v) => setMaxRuntime(Number(v) || 10)} style={{ width: 100 }} />
                <Space.Addon>minutes</Space.Addon>
              </Space.Compact>
            </Form.Item>
            <Divider titlePlacement="start" style={{ fontSize: 13 }}>Inbox</Divider>
            <Form.Item label="Inbox folder" extra="Agents or scripts put documents to review here (relative to the project folder).">
              <Input style={{ fontFamily: MONO }} value={inbox.folder} onChange={(e) => setInbox({ ...inbox, folder: e.target.value })} placeholder="inbox/open" />
            </Form.Item>
            <Alert
              type="info"
              showIcon
              style={{ marginBottom: 16 }}
              title={<>Item types and their actions are set on <b>To inbox</b> nodes now</>}
              description={<>On the board, drag from a node's right handle into empty space and choose <i>To inbox</i>, or use
                New node → To inbox. Its documents then arrive as that type, with the node's actions.</>}
            />
            {(inbox.types ?? []).length > 0 && (
              <Form.Item
                label="Older item types (project settings)"
                extra="Still applied to items that no To inbox node filed. They can't be edited here any more; remove them once a To inbox node covers them."
              >
                <Flex vertical gap={8}>
                  {(inbox.types ?? []).map((t, i) => (
                    <Flex key={i} gap={8} align="center" className="inbox-type-card legacy">
                      <span style={{ flex: 1, minWidth: 0 }}>
                        <b>{t.name}</b>
                        {t.pattern && <code style={{ marginLeft: 8 }}>{t.pattern}</code>}
                        <Typography.Text type="secondary" style={{ display: "block", fontSize: 12 }}>
                          {t.actions.map((a) => `${a.name} → ${a.folder}`).join(" · ") || "no actions"}
                        </Typography.Text>
                      </span>
                      <Button size="small" type="text" danger icon={<MinusCircleOutlined />}
                        onClick={() => setInbox({ ...inbox, types: (inbox.types ?? []).filter((_, j) => j !== i) })}>
                        Remove
                      </Button>
                    </Flex>
                  ))}
                </Flex>
              </Form.Item>
            )}

          </>
        )}
        {!project && !kick && (
          <Typography.Paragraph type="secondary" style={{ fontSize: 12, marginTop: 12, marginBottom: 0 }}>
            Tip: use "New folder" in the picker to start a fresh project directory.
          </Typography.Paragraph>
        )}
        {kick && (
          <Typography.Paragraph type="secondary" style={{ fontSize: 12, marginTop: 12, marginBottom: 0 }}>
            After creating, the project opens with the assistant at work: it analyses the code and creates nodes and triggers,
            but runs nothing. Needs the claude login.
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

/** Inbox actions: button name → folder the item moves to. */
export function ActionsEditor({ actions, onChange }: { actions: InboxAction[]; onChange: (a: InboxAction[]) => void }) {
  return (
    <Flex vertical gap={8}>
      {actions.map((a, i) => (
        <Flex key={i} gap={8} align="center">
          <Input style={{ width: 150 }} maxLength={40} placeholder={i === 0 ? "Approve" : "Backlog"} value={a.name}
            onChange={(e) => onChange(actions.map((x, j) => (j === i ? { ...x, name: e.target.value } : x)))} />
          <Typography.Text type="secondary">→</Typography.Text>
          <Input style={{ flex: 1, fontFamily: MONO }} placeholder={i === 0 ? "inbox/approved" : "backlog"} value={a.folder}
            onChange={(e) => onChange(actions.map((x, j) => (j === i ? { ...x, folder: e.target.value } : x)))} />
          <Button type="text" icon={<MinusCircleOutlined />} onClick={() => onChange(actions.filter((_, j) => j !== i))} />
        </Flex>
      ))}
      <Button type="dashed" size="small" icon={<PlusOutlined />} disabled={actions.length >= 12} style={{ alignSelf: "flex-start" }}
        onClick={() => onChange([...actions, { name: "", folder: "" }])}>
        Add action
      </Button>
    </Flex>
  );
}
