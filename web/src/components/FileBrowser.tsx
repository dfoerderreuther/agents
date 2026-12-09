import { useCallback, useEffect, useRef, useState } from "react";
import { App, Button, Flex, Input, Modal, Popconfirm, Switch, Tabs, Tag, Tooltip, Typography } from "antd";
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
  BranchesOutlined,
  SafetyOutlined,
  ReloadOutlined,
  CodeOutlined,
  FolderOpenOutlined,
} from "@ant-design/icons";
import { Tree, type NodeApi, type NodeRendererProps, type TreeApi } from "react-arborist";
import { api, type FileEntry, type Project, type RepositoryInfo } from "../lib/api";
import { needsRepositoryExclusion, repositoryBadge, shouldSuggestExclusion } from "../lib/repositories";
import FileViewer from "./FileViewer";
import ErrorBoundary from "./ErrorBoundary";
import { GitDiff, GitPanel } from "./GitPanel";
import Terminal from "./Terminal";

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
  repository?: RepositoryInfo | null;
}

const toNode = (e: FileEntry): FNode => ({ id: e.path, name: e.name, dir: e.dir, repository: e.repository, ...(e.dir ? { children: [], loaded: false } : {}) });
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

function nextRepository(nodes: FNode[], prompted: Set<string>): FNode | undefined {
  for (const n of nodes) {
    if (n.repository && shouldSuggestExclusion(n.repository) && !prompted.has(n.id)) return n;
    const child = nextRepository(n.children ?? [], prompted);
    if (child) return child;
  }
}

/** Project file browser: tree on the left, viewer/editor on the right. */
export default function FileBrowser({ project, onClose, initialPath }: Props) {
  const { message, modal } = App.useApp();
  const [data, setData] = useState<FNode[]>([]);
  const [selected, setSelected] = useState<FNode | null>(null);
  const [open, setOpen] = useState<string | null>(initialPath ?? null); // file shown in the viewer
  const [showHidden, setShowHidden] = useState(false);
  const [tab, setTab] = useState<"files" | "git" | "shell">("files");
  const [shellOpened, setShellOpened] = useState(false);
  const [shellKey, setShellKey] = useState(0);
  const [diffOf, setDiffOf] = useState<string | null>(null); // file whose diff the git tab shows
  const [repo, setRepo] = useState(""); // git repository folder inside the project
  const [creating, setCreating] = useState<{ dir: boolean; parent: string } | null>(null);
  const [newName, setNewName] = useState("");
  const [suggestion, setSuggestion] = useState<FNode | null>(null);
  const [repositoryBusy, setRepositoryBusy] = useState(false);
  const prompted = useRef(new Set<string>());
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
    prompted.current = new Set();
    setSuggestion(null);
    setSelected(null);
    setData([]);
    setTab("files");
    setShellOpened(false);
    load("");
  }, [load]);

  useEffect(() => {
    if (tab !== "files" || suggestion || repositoryBusy) return;
    const n = nextRepository(data, prompted.current);
    if (n) {
      prompted.current.add(n.id);
      setSuggestion(n);
    }
  }, [data, tab, suggestion, repositoryBusy]);

  const visible = (nodes: FNode[]): FNode[] =>
    showHidden ? nodes : nodes.filter((n) => !n.name.startsWith(".")).map((n) => (n.children ? { ...n, children: visible(n.children) } : n));

  function guard(next: () => void) {
    if (!dirty.current) return next();
    modal.confirm({ title: "Discard unsaved changes?", okText: "Discard", okButtonProps: { danger: true }, onOk: () => { dirty.current = false; next(); } });
  }

  // Where new files go: the selected folder, or the folder of the selected file.
  const targetDir = selected ? (selected.dir ? selected.id : parentOf(selected.id)) : "";
  const selectedNode = selected ? find(data, selected.id) : undefined;

  async function applyExclusion(node: FNode, untrack = false) {
    setRepositoryBusy(true);
    try {
      await api.gitExclude(project.id, node.id, untrack);
      await load(parentOf(node.id));
      setSuggestion(null);
      message.success("Repository excluded from parent Git");
    } catch (e) {
      message.error((e as Error).message);
    } finally {
      setRepositoryBusy(false);
    }
  }

  function confirmExclusion(node: FNode) {
    if (!node.repository?.tracked) return void applyExclusion(node);
    modal.confirm({
      title: "Stop tracking this repository in its parent?",
      content: `Files in ${node.id} are already tracked or staged in the parent. This removes them from the parent's index and stages their removal. Files remain on disk and the software repository is unchanged.`,
      okText: "Stop tracking and exclude",
      onOk: () => applyExclusion(node, true),
    });
  }

  async function dismissSuggestion() {
    if (!suggestion) return;
    setRepositoryBusy(true);
    try {
      await api.gitDismiss(project.id, suggestion.id);
      await load(parentOf(suggestion.id));
      setSuggestion(null);
    } catch (e) {
      message.error((e as Error).message);
    } finally {
      setRepositoryBusy(false);
    }
  }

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
        className={`fb-node ${node.isSelected ? "selected" : ""} ${open === d.id ? "open" : ""} ${d.repository ? "fb-repository" : ""}`}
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
        {d.repository && (
          <Tooltip title={d.repository.kind === "submodule" ? "Parent Git tracks this repository's commit reference" : d.repository.tracked ? "Already tracked or staged in parent Git" : d.repository.ignored ? "Excluded from parent Git" : "Independent repository; exclusion from parent Git is needed"}>
            <Tag className="fb-repo-badge" color={needsRepositoryExclusion(d.repository) ? "orange" : "blue"}>{repositoryBadge(d.repository)}</Tag>
          </Tooltip>
        )}
      </div>
    );
  }

  const shown = visible(data);

  const content = (
    <>
      <div className={onClose ? "fb" : "fb fb-inline"}>
        <Tabs
          className="fb-tabs"
          size="small"
          activeKey={tab}
          onChange={(v) => guard(() => {
            setTab(v as "files" | "git" | "shell");
            if (v === "shell") setShellOpened(true);
          })}
          items={[
            { key: "files", label: <span><FolderOpenOutlined /> Files</span> },
            { key: "git", label: <span><BranchesOutlined /> GIT</span> },
            { key: "shell", label: <span><CodeOutlined /> Shell</span> },
          ]}
        />
        <div className="fb-columns" style={{ display: tab === "shell" ? "none" : "flex" }}>
        <div className="fb-side">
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
          {selectedNode?.repository && (
            <Flex gap={4} className="fb-repo-actions">
              <Button size="small" icon={<BranchesOutlined />} onClick={() => guard(() => { setRepo(selectedNode.id); setDiffOf(null); setTab("git"); })}>Open Git</Button>
              {needsRepositoryExclusion(selectedNode.repository) && (
                <Button size="small" icon={<SafetyOutlined />} onClick={() => setSuggestion(selectedNode)}>Exclude from parent Git</Button>
              )}
            </Flex>
          )}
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
        {shellOpened && (
          <div className="fb-shell" style={{ display: tab === "shell" ? "flex" : "none" }}>
            <Flex align="center" gap={8} className="fb-shell-head">
              <Typography.Text className="mono" type="secondary" ellipsis title={project.folder} style={{ flex: 1 }}>{project.folder}</Typography.Text>
              <Button size="small" icon={<ReloadOutlined />} onClick={() => setShellKey((key) => key + 1)}>Reconnect</Button>
            </Flex>
            <div className="fb-shell-body">
              <Terminal agentId={project.id} accent={project.color} sessionKey={shellKey} socketPath={`/ws/projects/${encodeURIComponent(project.id)}/shell`} />
            </div>
          </div>
        )}
      </div>

      <Modal
        open={!!suggestion}
        title="Exclude this repository from parent Git?"
        okText="Yes"
        cancelText="No"
        confirmLoading={repositoryBusy}
        cancelButtonProps={{ disabled: repositoryBusy }}
        closable={!repositoryBusy}
        maskClosable={false}
        onOk={() => suggestion && confirmExclusion(suggestion)}
        onCancel={dismissSuggestion}
      >
        <p><strong>{suggestion?.id}</strong> has its own Git repository. Add its folder to {(suggestion?.repository?.parent || "the project folder") + "/.gitignore"}?</p>
        <p>Its files stay browsable and its Git controls remain separate. Choosing No keeps a warning badge; you can exclude it later from Files.</p>
      </Modal>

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
