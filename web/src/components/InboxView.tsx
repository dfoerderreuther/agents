import { useCallback, useEffect, useRef, useState } from "react";
import { App, Button, Empty, Flex, Tag, Tooltip, Typography } from "antd";
import { CheckOutlined, CopyOutlined, FileMarkdownOutlined, FileOutlined, InboxOutlined } from "@ant-design/icons";
import { copyText } from "../lib/clipboard";
import { api, type InboxItem, type InboxType, type Project } from "../lib/api";
import { clockTime, relTime } from "../lib/format";
import ErrorBoundary from "./ErrorBoundary";
import FileViewer from "./FileViewer";

interface Props {
  project: Project;
  onChanged: () => void;
  /** Opens the project's inbox settings; not given for users who can't change them. */
  onConfigure?: () => void;
  /** Opens the To inbox node that defines an item type. */
  onOpenNode?: (nodeId: string) => void;
}

/** Items waiting for review: list on the left, viewer/editor and inbox actions on the right. */
export default function InboxView({ project, onChanged, onConfigure, onOpenNode }: Props) {
  const { message } = App.useApp();
  const [items, setItems] = useState<InboxItem[] | null>(null);
  // item types: those of To inbox nodes, then older project-level ones
  const [types, setTypes] = useState<InboxType[]>(project.inbox.types ?? []);
  const [selected, setSelected] = useState<string | null>(null);
  const [dirty, setDirty] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [filter, setFilter] = useState<string>("all"); // all | a type name | "" (items without a type)
  const selectedRef = useRef(selected);
  selectedRef.current = selected;

  const load = useCallback(async () => {
    try {
      const res = await api.inbox(project.id);
      setItems(res.items);
      setTypes(res.types ?? []);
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

  const current = items?.find((i) => i.path === selected);
  const typeOf = (name: string | null | undefined) => types.find((t) => t.name === name);
  const actions = current?.type ? typeOf(current.type)?.actions ?? [] : project.inbox.actions;
  const shown = items?.filter((i) => filter === "all" || (i.type ?? "") === filter);
  // a filter that hides the selected item selects the first one it shows
  useEffect(() => {
    if (shown && selected && !shown.some((i) => i.path === selected)) setSelected(shown[0]?.path ?? null);
  }, [filter, items]); // eslint-disable-line react-hooks/exhaustive-deps
  const counts = new Map<string, number>();
  for (const i of items ?? []) counts.set(i.type ?? "", (counts.get(i.type ?? "") ?? 0) + 1);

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
          {types.length > 0 && counts.size > 1 && (
            <Flex wrap gap={4} style={{ marginTop: 8 }}>
              {[
                { value: "all", label: `All ${items?.length ?? 0}` },
                ...types.filter((t) => counts.has(t.name)).map((t) => ({ value: t.name, label: `${t.name} ${counts.get(t.name)}` })),
                ...(counts.has("") ? [{ value: "", label: `other ${counts.get("")}` }] : []),
              ].map((o) => (
                <Tag.CheckableTag key={o.value || "_other"} checked={filter === o.value} onChange={() => setFilter(o.value)} style={{ fontSize: 11.5 }}>
                  {o.label}
                </Tag.CheckableTag>
              ))}
            </Flex>
          )}
        </div>
        <div className="inbox-items">
          {shown?.map((i) => (
            <button key={i.path} type="button" className={`inbox-item ${i.path === selected ? "selected" : ""}`} onClick={() => setSelected(i.path)}>
              {/\.(md|markdown)$/i.test(i.name) ? <FileMarkdownOutlined /> : <FileOutlined />}
              <span className="inbox-item-text">
                <span className="inbox-item-name">{i.name.replace(/\.(md|markdown)$/i, "")}</span>
                {i.type && <span className="inbox-item-type">{i.type}</span>}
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
          <Typography.Text strong ellipsis style={{ minWidth: 0, maxWidth: "60%" }}>
            {current?.name ?? ""}
            {current?.type && <span className="inbox-item-type" style={{ marginLeft: 8 }}>{current.type}</span>}
          </Typography.Text>
          {current && (
            <Tooltip title="Copy file name">
              <Button size="small" type="text" icon={<CopyOutlined />} aria-label="Copy file name"
                onClick={() => copyText(current.name).then(() => message.success(`Copied ${current.name}`), (e) => message.error((e as Error).message))} />
            </Tooltip>
          )}
          <div style={{ flex: 1 }} />
          {current && actions.length === 0 && (() => {
            const nodeId = typeOf(current.type)?.node_id;
            if (nodeId && onOpenNode) return <Button size="small" onClick={() => onOpenNode(nodeId)}>Add actions to its To inbox node…</Button>;
            return null;
          })()}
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
