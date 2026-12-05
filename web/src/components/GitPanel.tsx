import { useCallback, useEffect, useRef, useState } from "react";
import { App, Button, Checkbox, Empty, Flex, Input, Popconfirm, Select, Spin, Tooltip, Typography } from "antd";
import { CloudUploadOutlined, FileOutlined, ReloadOutlined, UndoOutlined } from "@ant-design/icons";
import { api, type GitChange, type GitStatus } from "../lib/api";
import { relTime } from "../lib/format";

const LETTER: Record<GitChange["status"], string> = {
  modified: "M",
  added: "A",
  deleted: "D",
  renamed: "R",
  untracked: "U",
  conflict: "!",
};

interface PanelProps {
  project: string;
  /** Repository folder, relative to the project ("" = the project folder). */
  repo: string;
  onRepo: (repo: string) => void;
  /** Path (relative to the repository folder) whose diff is shown on the right. */
  active: string | null;
  onShow: (path: string | null) => void;
}

/** Left side of the Git tab: repository picker, HEAD, changed files, commit / revert / push. */
export function GitPanel({ project, repo, onRepo, active, onShow }: PanelProps) {
  const { message } = App.useApp();
  const [repos, setRepos] = useState<string[] | null>(null);

  useEffect(() => {
    api.gitRepos(project).then(
      (r) => {
        setRepos(r.repos);
        if (r.repos.length && !r.repos.includes(repo)) onRepo(r.repos[0]);
      },
      (e) => message.error((e as Error).message),
    );
  }, [project]);

  if (!repos) return <Flex justify="center" style={{ padding: 30 }}><Spin /></Flex>;
  if (!repos.length) return <Empty style={{ marginTop: 40 }} description="No git repository in this project" />;
  if (!repos.includes(repo)) return null;

  return (
    <div className="git-side">
      {repos.length > 1 && (
        <Select
          className="git-repo"
          size="small"
          value={repo}
          onChange={(v) => { onShow(null); onRepo(v); }}
          options={repos.map((r) => ({ value: r, label: r || "(project folder)" }))}
        />
      )}
      <RepoPanel key={repo} project={project} repo={repo} active={active} onShow={onShow} />
    </div>
  );
}

function RepoPanel({ project, repo, active, onShow }: Omit<PanelProps, "onRepo">) {
  const { message, modal } = App.useApp();
  const [st, setSt] = useState<GitStatus | null>(null);
  const [checked, setChecked] = useState<Set<string>>(new Set());
  const [msg, setMsg] = useState("");
  const [busy, setBusy] = useState<"commit" | "revert" | "push" | null>(null);
  const known = useRef(new Set<string>()); // paths in the previous status

  const apply = useCallback((s: GitStatus) => {
    setSt(s);
    const paths = s.repo ? s.changes.map((c) => c.path) : [];
    // Keep the selection for files that are still changed; check new ones by default.
    setChecked((prev) => new Set(paths.filter((p) => prev.has(p) || !known.current.has(p))));
    known.current = new Set(paths);
  }, []);

  const refresh = useCallback(async () => {
    try {
      apply(await api.gitStatus(project, repo));
    } catch (e) {
      message.error((e as Error).message);
    }
  }, [project, repo, apply]);

  useEffect(() => {
    known.current = new Set();
    refresh();
  }, [refresh]);

  if (!st) return <Flex justify="center" style={{ padding: 30 }}><Spin /></Flex>;
  if (!st.repo) return <Empty style={{ marginTop: 40 }} description="Not a git repository" />;

  const changes = st.changes;
  const selected = changes.filter((c) => checked.has(c.path)).map((c) => c.path);
  const allChecked = selected.length === changes.length && changes.length > 0;

  async function run(kind: "commit" | "revert" | "push", fn: () => Promise<void>) {
    setBusy(kind);
    try {
      await fn();
    } catch (e) {
      message.error((e as Error).message);
    } finally {
      setBusy(null);
    }
  }

  const commit = () =>
    run("commit", async () => {
      apply(await api.gitCommit(project, repo, msg, selected));
      setMsg("");
      onShow(null);
      message.success("Committed");
    });

  const revert = (paths: string[]) =>
    run("revert", async () => {
      apply(await api.gitRevert(project, repo, paths));
      if (active && paths.includes(active)) onShow(null);
    });

  const push = () =>
    run("push", async () => {
      const res = await api.gitPush(project, repo);
      apply(res.status);
      modal.info({ title: "Pushed", width: 560, content: <pre className="git-output">{res.output || "Done."}</pre> });
    });

  return (
    <div className="git-side">
      <div className="git-head">
        <Flex align="center" gap={8}>
          <span className="git-branch mono">{st.branch}</span>
          {st.head && (
            <Typography.Text copyable={{ text: st.head.hash, tooltips: ["Copy full hash", "Copied"] }} className="mono git-hash">
              {st.head.short}
            </Typography.Text>
          )}
          <div style={{ flex: 1 }} />
          <Tooltip title="Refresh">
            <Button size="small" type="text" icon={<ReloadOutlined />} onClick={refresh} />
          </Tooltip>
        </Flex>
        {st.head ? (
          <div className="git-subject" title={st.head.subject}>
            {st.head.subject} <span className="git-dim">· {st.head.author} · {relTime(st.head.time)}</span>
          </div>
        ) : (
          <div className="git-subject git-dim">No commits yet</div>
        )}
        <Flex align="center" gap={8} style={{ marginTop: 8 }}>
          <span className="git-dim mono" style={{ fontSize: 11.5, flex: 1 }}>
            {st.upstream ? `${st.upstream} · ↑${st.ahead ?? 0} ↓${st.behind ?? 0}` : "no upstream"}
          </span>
          <Button size="small" icon={<CloudUploadOutlined />} loading={busy === "push"} disabled={!!busy || (!!st.upstream && !st.ahead)} onClick={push}>
            Push
          </Button>
        </Flex>
      </div>

      <Flex align="center" gap={8} className="git-listhead">
        <Checkbox
          checked={allChecked}
          indeterminate={selected.length > 0 && !allChecked}
          disabled={!changes.length}
          onChange={(e) => setChecked(new Set(e.target.checked ? changes.map((c) => c.path) : []))}
        />
        <span style={{ flex: 1 }}>{changes.length ? `${changes.length} changed` : "No changes"}</span>
        <Popconfirm
          title={`Revert ${selected.length} file${selected.length === 1 ? "" : "s"}?`}
          description="Uncommitted changes are lost; new files are deleted."
          okText="Revert"
          okButtonProps={{ danger: true }}
          disabled={!selected.length}
          onConfirm={() => revert(selected)}
        >
          <Tooltip title="Revert selected">
            <Button size="small" type="text" danger icon={<UndoOutlined />} disabled={!selected.length || !!busy} loading={busy === "revert"} />
          </Tooltip>
        </Popconfirm>
      </Flex>

      <div className="git-list">
        {changes.map((c) => (
          <div key={c.path} className={`git-item ${active === c.path ? "active" : ""}`} onClick={() => onShow(c.path)}>
            <Checkbox
              checked={checked.has(c.path)}
              onClick={(e) => e.stopPropagation()}
              onChange={(e) => {
                const next = new Set(checked);
                if (e.target.checked) next.add(c.path);
                else next.delete(c.path);
                setChecked(next);
              }}
            />
            <span className={`git-st git-st-${c.status}`} title={c.status}>{LETTER[c.status]}</span>
            <span className="git-path" title={c.orig ? `${c.orig} → ${c.path}` : c.path}>
              <span className="git-name">{c.path.split("/").pop()}</span>
              <span className="git-dir">{c.path.includes("/") ? c.path.slice(0, c.path.lastIndexOf("/")) : ""}</span>
            </span>
          </div>
        ))}
      </div>

      <div className="git-commit">
        <Input.TextArea
          value={msg}
          onChange={(e) => setMsg(e.target.value)}
          placeholder="Commit message"
          autoSize={{ minRows: 2, maxRows: 6 }}
          onKeyDown={(e) => {
            if (e.key === "Enter" && (e.metaKey || e.ctrlKey) && msg.trim() && selected.length) commit();
          }}
        />
        <Button
          type="primary"
          block
          style={{ marginTop: 8 }}
          disabled={!msg.trim() || !selected.length || !!busy}
          loading={busy === "commit"}
          onClick={commit}
        >
          Commit {selected.length ? `${selected.length} file${selected.length === 1 ? "" : "s"}` : ""}
        </Button>
      </div>
    </div>
  );
}

interface DiffProps {
  project: string;
  repo: string;
  path: string;
  onOpen: (path: string) => void;
}

/** Right side of the Git tab: unified diff of one file against HEAD. */
export function GitDiff({ project, repo, path, onOpen }: DiffProps) {
  const [data, setData] = useState<{ diff: string; truncated: boolean } | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setData(null);
    setError(null);
    api.gitDiff(project, repo, path).then(setData, (e) => setError((e as Error).message));
  }, [project, repo, path]);

  const lines = data?.diff.split("\n") ?? [];
  const body = lines.findIndex((l) => l.startsWith("@@"));

  return (
    <div className="fb-viewer">
      <Flex align="center" gap={10} className="fb-viewer-head">
        <span className="mono" style={{ fontSize: 13, flex: 1, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{repo ? `${repo}/${path}` : path}</span>
        <Button size="small" icon={<FileOutlined />} onClick={() => onOpen(path)}>Open file</Button>
      </Flex>
      <div className="fb-viewer-body">
        {error ? (
          <Typography.Text type="danger" style={{ padding: 16 }}>{error}</Typography.Text>
        ) : !data ? (
          <Flex justify="center" style={{ padding: 30 }}><Spin /></Flex>
        ) : !data.diff.trim() ? (
          <div className="fb-empty"><Typography.Text type="secondary">No textual changes.</Typography.Text></div>
        ) : (
          <pre className="git-diff mono">
            {(body >= 0 ? lines.slice(body) : lines).map((l, i) => (
              <div
                key={i}
                className={
                  l.startsWith("@@") ? "hunk" : l.startsWith("+") ? "add" : l.startsWith("-") ? "del" : l.startsWith("Binary") ? "hunk" : undefined
                }
              >
                {l || " "}
              </div>
            ))}
            {data.truncated && <div className="hunk">… diff truncated</div>}
          </pre>
        )}
      </div>
    </div>
  );
}
