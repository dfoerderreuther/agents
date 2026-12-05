import { useCallback, useEffect, useRef, useState } from "react";
import { App, Button, Empty, Flex, Tooltip, Typography } from "antd";
import { CheckOutlined, FileMarkdownOutlined, FileOutlined, InboxOutlined } from "@ant-design/icons";
import { api, type InboxItem, type Project } from "../lib/api";
import { clockTime, relTime } from "../lib/format";
import ErrorBoundary from "./ErrorBoundary";
import FileViewer from "./FileViewer";

interface Props {
  project: Project;
  onChanged: () => void;
  /** Opens the project's inbox settings; not given for users who can't change them. */
  onConfigure?: () => void;
}

/** Items waiting for review: list on the left, viewer/editor and inbox actions on the right. */
export default function InboxView({ project, onChanged, onConfigure }: Props) {
  const { message } = App.useApp();
  const [items, setItems] = useState<InboxItem[] | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [dirty, setDirty] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const selectedRef = useRef(selected);
  selectedRef.current = selected;

  const load = useCallback(async () => {
    try {
      const res = await api.inbox(project.id);
      setItems(res.items);
      setError(null);
      // keep the selection while it exists; otherwise show the newest item
      const cur = selectedRef.current;
      if (!cur || !res.items.some((i) => i.path === cur)) setSelected(res.items[0]?.path ?? null);
    } catch (e) {
      setError((e as Error).message);
    }
  }, [project.id]);

  useEffect(() => {
    setItems(null);
    setSelected(null);
    load();
    const t = setInterval(load, 3000);
    return () => clearInterval(t);
  }, [load]);

  async function act(action: string) {
    if (!selected || !items) return;
    const idx = items.findIndex((i) => i.path === selected);
    setBusy(action);
    try {
      const res = await api.inboxAction(project.id, selected, action);
      message.success(`${action}: moved to ${res.path}`);
      const rest = items.filter((i) => i.path !== selected);
      setItems(rest);
      setSelected(rest[Math.min(idx, rest.length - 1)]?.path ?? null);
      setDirty(false);
      onChanged();
    } catch (e) {
      message.error((e as Error).message);
    } finally {
      setBusy(null);
    }
  }

  const actions = project.inbox.actions;
  const current = items?.find((i) => i.path === selected);

  if (error) return <Empty description={error} style={{ padding: 60 }} />;

  if (items && items.length === 0) {
    return (
      <Empty
        style={{ padding: "60px 0", border: "1px dashed #252b37", borderRadius: 12 }}
        image={<InboxOutlined style={{ fontSize: 44, color: "#3a4254" }} />}
        description={
          <>
            <div>Nothing to review</div>
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
              Agents or scripts put documents into <code>{project.inbox.folder}/</code>; new items show up here and send a notification.
            </Typography.Text>
          </>
        }
      >
        {onConfigure && <Button onClick={onConfigure}>Inbox settings</Button>}
      </Empty>
    );
  }

  return (
    <div className="inbox">
      <div className="inbox-list">
        <div className="inbox-list-head">
          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
            {items ? `${items.length} item${items.length === 1 ? "" : "s"}` : "…"} · <code>{project.inbox.folder}</code>
          </Typography.Text>
        </div>
        <div className="inbox-items">
          {items?.map((i) => (
            <button key={i.path} type="button" className={`inbox-item ${i.path === selected ? "selected" : ""}`} onClick={() => setSelected(i.path)}>
              {/\.(md|markdown)$/i.test(i.name) ? <FileMarkdownOutlined /> : <FileOutlined />}
              <span className="inbox-item-text">
                <span className="inbox-item-name">{i.name.replace(/\.(md|markdown)$/i, "")}</span>
                <Tooltip title={new Date(i.mtime * 1000).toLocaleString()}>
                  <span className="inbox-item-date">{clockTime(i.mtime)} · {relTime(i.mtime)}</span>
                </Tooltip>
              </span>
            </button>
          ))}
        </div>
      </div>
      <div className="inbox-main">
        <Flex align="center" gap={8} wrap className="inbox-actions">
          <Typography.Text strong ellipsis style={{ flex: 1, minWidth: 120 }}>{current?.name ?? ""}</Typography.Text>
          {actions.length === 0 && onConfigure && (
            <Button size="small" onClick={onConfigure}>Add inbox actions…</Button>
          )}
          {actions.map((a, n) => (
            <Tooltip key={a.name} title={dirty ? "Save or discard your changes first" : <>Move to <code>{a.folder}/</code></>}>
              <Button
                type={n === 0 ? "primary" : "default"}
                icon={n === 0 ? <CheckOutlined /> : undefined}
                disabled={!current || dirty}
                loading={busy === a.name}
                onClick={() => act(a.name)}
              >
                {a.name}
              </Button>
            </Tooltip>
          ))}
        </Flex>
        <div className="inbox-viewer">
          {selected ? (
            <ErrorBoundary key={selected}>
              <FileViewer project={project.id} path={selected} onDirty={setDirty} />
            </ErrorBoundary>
          ) : (
            <div className="fb-empty"><Typography.Text type="secondary">Select an item</Typography.Text></div>
          )}
        </div>
      </div>
    </div>
  );
}
