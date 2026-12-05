import { useState } from "react";
import { App, Button, Flex, Input, Popconfirm, Tag, Tooltip, Typography } from "antd";
import { DeleteOutlined, EditOutlined, PlusOutlined, StarFilled, StarOutlined } from "@ant-design/icons";
import { api, type ApiKey } from "../lib/api";
import { relTime } from "../lib/format";
import { MONO } from "../theme";

interface Props {
  keys: ApiKey[];
  onChange: (keys: ApiKey[]) => void;
}

type Draft = { id?: string; name: string; key: string };

/** OpenRouter API keys for the whole program: named, write-only (only the last 4 characters are shown). */
export default function ApiKeysCard({ keys, onChange }: Props) {
  const { message } = App.useApp();
  const [draft, setDraft] = useState<Draft | null>(null);
  const [busy, setBusy] = useState(false);

  async function run(fn: () => Promise<{ openrouter_keys: ApiKey[] }>, ok?: string) {
    setBusy(true);
    try {
      onChange((await fn()).openrouter_keys);
      if (ok) message.success(ok);
      return true;
    } catch (e) {
      message.error((e as Error).message);
      return false;
    } finally {
      setBusy(false);
    }
  }

  async function save() {
    if (!draft) return;
    const name = draft.name.trim();
    const key = draft.key.trim();
    if (!name) return message.error("Give the key a name");
    if (!draft.id && !key) return message.error("Paste the API key");
    const done = draft.id
      ? await run(() => api.updateOpenRouterKey(draft.id!, { name, ...(key ? { key } : {}) }), "Key saved")
      : await run(() => api.addOpenRouterKey(name, key), "Key added");
    if (done) setDraft(null);
  }

  const editor = draft && (
    <Flex vertical gap={8} style={{ padding: 10, border: "1px solid #252b37", borderRadius: 8, background: "#0e1015" }}>
      <Flex gap={8}>
        <Input style={{ width: 180 }} maxLength={60} placeholder="Name, e.g. default" value={draft.name} autoFocus
          onChange={(e) => setDraft({ ...draft, name: e.target.value })} />
        <Input.Password style={{ flex: 1, fontFamily: MONO }} placeholder={draft.id ? "New key (empty: keep the current one)" : "sk-or-v1-…"}
          value={draft.key} autoComplete="off" onChange={(e) => setDraft({ ...draft, key: e.target.value })} onPressEnter={save} />
      </Flex>
      <Flex gap={8} justify="flex-end">
        <Button size="small" onClick={() => setDraft(null)}>Cancel</Button>
        <Button size="small" type="primary" loading={busy} onClick={save}>{draft.id ? "Save" : "Add key"}</Button>
      </Flex>
    </Flex>
  );

  return (
    <>
      <Flex justify="space-between" align="center" style={{ marginBottom: 12 }}>
        <Typography.Text type="secondary" style={{ fontSize: 13 }}>
          Stored in <code>backend/agents.db</code>, never sent back to the browser. The starred key is the default.
        </Typography.Text>
        <Button icon={<PlusOutlined />} disabled={!!draft} onClick={() => setDraft({ name: keys.length ? "" : "default", key: "" })}>Add key</Button>
      </Flex>
      <Flex vertical gap={6}>
        {keys.length === 0 && !draft && <Typography.Text type="secondary" style={{ fontSize: 13 }}>No keys yet.</Typography.Text>}
        {keys.map((k) =>
          draft?.id === k.id ? (
            <div key={k.id}>{editor}</div>
          ) : (
            <Flex key={k.id} align="center" gap={10} className="apikey-row">
              <Tooltip title={k.default ? "Default key" : "Make default"}>
                <Button type="text" size="small" disabled={k.default || busy}
                  icon={k.default ? <StarFilled style={{ color: "#ffb84d" }} /> : <StarOutlined />}
                  onClick={() => run(() => api.updateOpenRouterKey(k.id, { default: true }))} />
              </Tooltip>
              <span style={{ fontWeight: 500, minWidth: 120 }}>{k.name}</span>
              <Tag className="mono" style={{ fontFamily: MONO }}>{k.hint}</Tag>
              <Typography.Text type="secondary" style={{ fontSize: 12, flex: 1 }}>
                {k.updated_at ? `replaced ${relTime(k.updated_at)}` : `added ${relTime(k.created_at)}`}
              </Typography.Text>
              <Tooltip title="Rename or replace the key">
                <Button type="text" size="small" icon={<EditOutlined />} disabled={!!draft} onClick={() => setDraft({ id: k.id, name: k.name, key: "" })} />
              </Tooltip>
              <Popconfirm title={`Delete key "${k.name}"?`} okText="Delete" okButtonProps={{ danger: true }}
                onConfirm={() => run(() => api.removeOpenRouterKey(k.id), "Key deleted")}>
                <Button type="text" size="small" danger icon={<DeleteOutlined />} disabled={busy} />
              </Popconfirm>
            </Flex>
          ),
        )}
        {draft && !draft.id && editor}
      </Flex>
    </>
  );
}
