import { useEffect, useState } from "react";
import { Breadcrumb, Button, Empty, Input, Spin, Typography } from "antd";
import { FolderAddOutlined, FolderFilled, RollbackOutlined } from "@ant-design/icons";
import { api, type FsListing } from "../lib/api";

interface Props {
  start?: string;
  /** Restrict browsing to this folder and below. */
  base?: string;
  onPick: (path: string) => void;
  onCancel: () => void;
}

export default function FolderPicker({ start, base, onPick, onCancel }: Props) {
  const [listing, setListing] = useState<FsListing | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [creating, setCreating] = useState(false);
  const [newName, setNewName] = useState("");

  async function load(path?: string) {
    setLoading(true);
    setError(null);
    try {
      setListing(await api.fsList(path, base));
    } catch (e) {
      setError((e as Error).message);
      if (path) setListing(await api.fsList(undefined, base).catch(() => null));
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    load(start || undefined);
  }, []);

  async function create() {
    const name = newName.trim();
    if (!listing || !name) return;
    if (/[/\\]|^\.\.?$/.test(name)) return setError("Use a plain folder name");
    try {
      const { path } = await api.mkdir(`${listing.path}/${name}`);
      setNewName("");
      setCreating(false);
      await load(path);
    } catch (e) {
      setError((e as Error).message);
    }
  }

  const crumbs = listing
    ? (() => {
        const rel = listing.path.slice(listing.root.length).split("/").filter(Boolean);
        return [
          { name: base ? listing.root.split("/").pop()! : "~", path: listing.root },
          ...rel.map((name, i) => ({ name, path: listing.root + "/" + rel.slice(0, i + 1).join("/") })),
        ];
      })()
    : [];

  return (
    <div className="folder-box">
      <div className="folder-crumbs">
        <Breadcrumb
          items={crumbs.map((c) => ({ title: <a onClick={() => load(c.path)}>{c.name}</a> }))}
        />
      </div>

      <Spin spinning={loading} size="small">
        <div className="folder-list">
          {listing?.parent && (
            <button type="button" className="folder-row" style={{ color: "#8a93a6" }} onClick={() => load(listing.parent!)}>
              <RollbackOutlined /> ..
            </button>
          )}
          {listing?.entries.map((e) => (
            <button type="button" key={e.path} className="folder-row" onClick={() => load(e.path)}>
              <FolderFilled style={{ color: "#5d6576" }} />
              <span style={{ overflow: "hidden", textOverflow: "ellipsis" }}>{e.name}</span>
            </button>
          ))}
          {listing && listing.entries.length === 0 && (
            <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="No subfolders" style={{ marginTop: 28 }} />
          )}
        </div>
      </Spin>

      {error && (
        <div style={{ padding: "6px 14px", borderTop: "1px solid #252b37" }}>
          <Typography.Text type="danger" style={{ fontSize: 12 }}>{error}</Typography.Text>
        </div>
      )}

      <div className="folder-foot">
        {creating ? (
          <>
            <Input
              autoFocus
              placeholder="new-folder-name"
              value={newName}
              onChange={(e) => setNewName(e.target.value)}
              onPressEnter={(e) => { e.preventDefault(); create(); }}
              onKeyDown={(e) => { if (e.key === "Escape") { e.stopPropagation(); setCreating(false); } }}
            />
            <Button onClick={create} type="primary">Create</Button>
            <Button onClick={() => setCreating(false)}>Cancel</Button>
          </>
        ) : (
          <>
            <Button type="text" icon={<FolderAddOutlined />} onClick={() => setCreating(true)}>New folder</Button>
            <div style={{ flex: 1 }} />
            <Button onClick={onCancel}>Cancel</Button>
            <Button type="primary" disabled={!listing} onClick={() => listing && onPick(listing.path)}>
              Use this folder
            </Button>
          </>
        )}
      </div>
    </div>
  );
}
