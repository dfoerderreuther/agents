import { useCallback, useEffect, useRef, useState } from "react";
import { App, Button, Flex, Input, Modal, Popconfirm, Segmented, Switch, Tooltip, Typography } from "antd";
import {
  CaretDownFilled,
  CaretRightFilled,
  DeleteOutlined,
  EditOutlined,
  FileAddOutlined,
  FileOutlined,
  FolderAddOutlined,
  FolderFilled,
  FolderOpenFilled,
  ReloadOutlined,
} from "@ant-design/icons";
import { Tree, type NodeApi, type NodeRendererProps, type TreeApi } from "react-arborist";
import { api, type FileEntry, type Project } from "../lib/api";
import FileViewer from "./FileViewer";
import ErrorBoundary from "./ErrorBoundary";
import { GitDiff, GitPanel } from "./GitPanel";

interface Props {
  project: Project;
  /** Dialog mode; without it the browser renders inline (project Files tab). */
  onClose?: () => void;
  /** Open this file first (relative to the project folder). */
  initialPath?: string | null;
}

/** Tree node. Folders load their children when first opened. */
interface FNode {
  id: string; // path relative to the project folder
  name: string;
  dir: boolean;
  loaded?: boolean;
  children?: FNode[];
}

const toNode = (e: FileEntry): FNode => ({ id: e.path, name: e.name, dir: e.dir, ...(e.dir ? { children: [], loaded: false } : {}) });
const parentOf = (p: string) => (p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : "");
const join = (dir: string, name: string) => (dir ? `${dir}/${name}` : name);

/** Replace the children of `dir` ("" = root), keeping already loaded sub-folders. */
function withChildren(nodes: FNode[], dir: string, fresh: FNode[]): FNode[] {
  const merge = (old: FNode[] | undefined) =>
    fresh.map((n) => {
      const prev = old?.find((o) => o.id === n.id);
      return prev && prev.dir && n.dir ? { ...n, loaded: prev.loaded, children: prev.children } : n;
    });
  if (dir === "") return merge(nodes);
  return nodes.map((n) =>
    n.id === dir ? { ...n, loaded: true, children: merge(n.children) } : n.dir && n.children && dir.startsWith(n.id + "/") ? { ...n, children: withChildren(n.children, dir, fresh) } : n,
  );
}

function find(nodes: FNode[], id: string): FNode | undefined {
  for (const n of nodes) {
    if (n.id === id) return n;
    if (n.children && id.startsWith(n.id + "/")) {
      const hit = find(n.children, id);
      if (hit) return hit;
    }
  }
}

/** Project file browser: tree on the left, viewer/editor on the right. */
export default function FileBrowser({ project, onClose, initialPath }: Props) {
  const { message, modal } = App.useApp();
  const [data, setData] = useState<FNode[]>([]);
  const [selected, setSelected] = useState<FNode | null>(null);
  const [open, setOpen] = useState<string | null>(initialPath ?? null); // file shown in the viewer
  const [showHidden, setShowHidden] = useState(false);
  const [tab, setTab] = useState<"files" | "git">("files");
  const [diffOf, setDiffOf] = useState<string | null>(null); // file whose diff the git tab shows
  const [repo, setRepo] = useState(""); // git repository folder inside the project
  const [creating, setCreating] = useState<{ dir: boolean; parent: string } | null>(null);
  const [newName, setNewName] = useState("");
  const dirty = useRef(false);
  const tree = useRef<TreeApi<FNode>>(null);
  const [size, setSize] = useState({ w: 300, h: 400 });
  // Callback ref: the modal mounts its body after the first effect pass, so a
  // plain ref + useEffect never sees the element and the tree keeps its default size.
  const observer = useRef<ResizeObserver | null>(null);
  const box = useCallback((el: HTMLDivElement | null) => {
    observer.current?.disconnect();
    observer.current = null;
    if (!el) return;
    const measure = () => setSize({ w: el.clientWidth, h: el.clientHeight });
    observer.current = new ResizeObserver(measure);
    observer.current.observe(el);
    measure();
  }, []);

  const load = useCallback(
    async (dir: string) => {
      try {
        const res = await api.listFiles(project.id, dir);
        setData((d) => withChildren(d, dir, res.entries.map(toNode)));
      } catch (e) {
        message.error((e as Error).message);
      }
    },
    [project.id],
  );

  useEffect(() => {
    load("");
  }, [load]);

  const visible = (nodes: FNode[]): FNode[] =>
    showHidden ? nodes : nodes.filter((n) => !n.name.startsWith(".")).map((n) => (n.children ? { ...n, children: visible(n.children) } : n));

  function guard(next: () => void) {
    if (!dirty.current) return next();
    modal.confirm({ title: "Discard unsaved changes?", okText: "Discard", okButtonProps: { danger: true }, onOk: () => { dirty.current = false; next(); } });
  }

  // Where new files go: the selected folder, or the folder of the selected file.
  const targetDir = selected ? (selected.dir ? selected.id : parentOf(selected.id)) : "";

  async function create() {
    if (!creating) return;
    const name = newName.trim();
    if (!name || name.includes("/") || name === "." || name === "..") return message.error("Enter a plain name");
    const path = join(creating.parent, name);
    try {
      await api.createFile(project.id, path, creating.dir);
      await load(creating.parent);
      if (creating.parent) tree.current?.open(creating.parent);
      if (!creating.dir) guard(() => setOpen(path));
      setCreating(null);
      setNewName("");
    } catch (e) {
      message.error((e as Error).message);
    }
  }

  async function remove(node: FNode) {
    try {
      await api.deleteFile(project.id, node.id);
      if (open && (open === node.id || open.startsWith(node.id + "/"))) {
        dirty.current = false;
        setOpen(null);
      }
      setSelected(null);
      await load(parentOf(node.id));
    } catch (e) {
      message.error((e as Error).message);
    }
  }

  async function rename({ id, name }: { id: string; name: string }) {
    const clean = name.trim();
    if (!clean || clean.includes("/") || clean === id.split("/").pop()) return;
    const dst = join(parentOf(id), clean);
    try {
      await api.moveFile(project.id, id, dst);
      if (open === id) setOpen(dst);
      await load(parentOf(id));
    } catch (e) {
      message.error((e as Error).message);
    }
  }

  async function move({ dragIds, parentId }: { dragIds: string[]; parentId: string | null }) {
    const dest = parentId ?? "";
    const touched = new Set<string>([dest]);
    for (const id of dragIds) {
      if (parentOf(id) === dest) continue;
      const dst = join(dest, id.split("/").pop()!);
      try {
        await api.moveFile(project.id, id, dst);
        if (open === id) setOpen(dst);
        touched.add(parentOf(id));
      } catch (e) {
        message.error((e as Error).message);
      }
    }
    for (const d of touched) await load(d);
  }

  function Node({ node, style, dragHandle }: NodeRendererProps<FNode>) {
    const d = node.data;
    return (
      <div
        ref={dragHandle}
        style={style}
        className={`fb-node ${node.isSelected ? "selected" : ""} ${open === d.id ? "open" : ""}`}
        onClick={() => d.dir && node.toggle()}
        onDoubleClick={(e) => {
          e.stopPropagation();
          node.edit();
        }}
      >
        <span className="fb-caret">{d.dir ? (node.isOpen ? <CaretDownFilled /> : <CaretRightFilled />) : null}</span>
        <span className="fb-icon">{d.dir ? (node.isOpen ? <FolderOpenFilled /> : <FolderFilled />) : <FileOutlined />}</span>
        {node.isEditing ? (
          <input
            autoFocus
            className="fb-rename"
            defaultValue={d.name}
            onFocus={(e) => e.currentTarget.select()}
            onBlur={() => node.reset()}
            onKeyDown={(e) => {
              if (e.key === "Escape") node.reset();
              if (e.key === "Enter") node.submit(e.currentTarget.value);
            }}
          />
        ) : (
          <span className="fb-name">{d.name}</span>
        )}
      </div>
    );
  }

  const shown = visible(data);

  const content = (
    <>
      <div className={onClose ? "fb" : "fb fb-inline"}>
        <div className="fb-side">
          <Segmented
            className="fb-tabs"
            block
            size="small"
            value={tab}
            onChange={(v) => setTab(v as "files" | "git")}
            options={[{ label: "Files", value: "files" }, { label: "Git", value: "git" }]}
          />
          {tab === "git" ? (
            <GitPanel project={project.id} repo={repo} onRepo={setRepo} active={diffOf} onShow={setDiffOf} />
          ) : (
          <>
          <Flex align="center" gap={2} className="fb-toolbar">
            <Tooltip title={`New file in ${targetDir || "project folder"}`}>
              <Button size="small" type="text" icon={<FileAddOutlined />} onClick={() => { setNewName(""); setCreating({ dir: false, parent: targetDir }); }} />
            </Tooltip>
            <Tooltip title={`New folder in ${targetDir || "project folder"}`}>
              <Button size="small" type="text" icon={<FolderAddOutlined />} onClick={() => { setNewName(""); setCreating({ dir: true, parent: targetDir }); }} />
            </Tooltip>
            <Tooltip title="Rename">
              <Button size="small" type="text" icon={<EditOutlined />} disabled={!selected} onClick={() => selected && tree.current?.edit(selected.id)} />
            </Tooltip>
            {selected ? (
              <Popconfirm
                title={`Delete ${selected.name}?`}
                description={selected.dir ? "The folder and everything in it is deleted. This can't be undone." : "This can't be undone."}
                okText="Delete"
                okButtonProps={{ danger: true }}
                onConfirm={() => remove(selected)}
              >
                <Tooltip title="Delete"><Button size="small" type="text" danger icon={<DeleteOutlined />} /></Tooltip>
              </Popconfirm>
            ) : (
              <Button size="small" type="text" danger icon={<DeleteOutlined />} disabled />
            )}
            <div style={{ flex: 1 }} />
            <Tooltip title="Show hidden files">
              <Switch size="small" checked={showHidden} onChange={setShowHidden} />
            </Tooltip>
            <Tooltip title="Refresh">
              <Button size="small" type="text" icon={<ReloadOutlined />} onClick={() => { setData([]); load(""); }} />
            </Tooltip>
          </Flex>
          <div ref={box} className="fb-tree">
            <Tree<FNode>
              ref={tree}
              data={shown}
              width={size.w}
              height={size.h}
              rowHeight={26}
              indent={14}
              openByDefault={false}
              disableMultiSelection
              childrenAccessor={(d) => (d.dir ? d.children ?? [] : null)}
              disableDrop={({ parentNode }) => !!parentNode && !parentNode.isRoot && !parentNode.data.dir}
              onToggle={(id) => {
                const n = find(data, id);
                if (n?.dir && !n.loaded) load(id);
              }}
              onSelect={(nodes: NodeApi<FNode>[]) => setSelected(nodes[0]?.data ?? null)}
              onActivate={(node) => !node.data.dir && guard(() => setOpen(node.data.id))}
              onRename={rename}
              onMove={move}
            >
              {Node}
            </Tree>
          </div>
          </>
          )}
        </div>
        <div className="fb-main">
          {tab === "git" ? (
            diffOf ? (
              <GitDiff
                key={`${repo}:${diffOf}`}
                project={project.id}
                repo={repo}
                path={diffOf}
                onOpen={(p) => guard(() => { setOpen(repo ? `${repo}/${p}` : p); setTab("files"); })}
              />
            ) : (
              <div className="fb-empty">
                <Typography.Text type="secondary">Select a changed file to see its diff.</Typography.Text>
              </div>
            )
          ) : open ? (
            <ErrorBoundary key={open}>
              <FileViewer project={project.id} path={open} onDirty={(v) => { dirty.current = v; }} />
            </ErrorBoundary>
          ) : (
            <div className="fb-empty">
              <Typography.Text type="secondary">Select a file. Double-click a name to rename it; drag to move.</Typography.Text>
            </div>
          )}
        </div>
      </div>

      <Modal
        open={!!creating}
        title={creating?.dir ? "New folder" : "New file"}
        okText="Create"
        onOk={create}
        onCancel={() => setCreating(null)}
        destroyOnHidden
      >
        <Typography.Text type="secondary" className="mono" style={{ fontSize: 12 }}>{creating?.parent || "."}/</Typography.Text>
        <Input autoFocus value={newName} onChange={(e) => setNewName(e.target.value)} onPressEnter={create}
          placeholder={creating?.dir ? "folder-name" : "notes.md"} style={{ fontFamily: "var(--mono, monospace)", marginTop: 6 }} />
      </Modal>
    </>
  );

  if (!onClose) return content;
  return (
    <Modal
      open
      onCancel={() => guard(onClose)}
      footer={null}
      width="96vw"
      centered
      destroyOnHidden
      title={
        <Flex align="center" gap={10}>
          <span className="swatch" style={{ background: project.color }} />
          Files · {project.name}
        </Flex>
      }
      styles={{ body: { padding: 0 } }}
    >
      {content}
    </Modal>
  );
}
