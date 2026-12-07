import { useEffect, useRef, useState } from "react";
import { App, Button, Flex, Input, Popconfirm, Tooltip, Typography } from "antd";
import { CommentOutlined, DoubleRightOutlined, PlusOutlined, SendOutlined, StopOutlined } from "@ant-design/icons";
import { api, type AssistantProvider, type Project, type TranscriptEntry } from "../lib/api";
import { MONO } from "../theme";
import { TranscriptEntries } from "./Transcript";

interface Props {
  project: Project;
  /** The selected provider is enabled (and Claude has not reported a missing login). */
  available: boolean;
  provider: AssistantProvider;
  /** The assistant changed something: reload nodes and triggers. */
  onChanged: () => void;
}

const SUGGESTIONS = [
  "What does this project do?",
  "Add a schedule that runs a node every weekday at 8:00",
  "Create an OpenRouter agent that writes a portrait image of the name it gets",
  "Why did the last run fail?",
];

/** Chat with the selected CLI about the project through the agents MCP server. */
export default function AssistantPanel({ project, available, provider, onChanged }: Props) {
  const providerName = provider === "github" ? "GitHub Copilot" : "Claude";
  const { message } = App.useApp();
  const [open, setOpenState] = useState(() => localStorage.getItem("agents.assistant") !== "closed");
  const [entries, setEntries] = useState<TranscriptEntry[]>([]);
  const [busy, setBusy] = useState(false);
  const [text, setText] = useState("");
  const [sending, setSending] = useState(false);
  const seq = useRef(0);
  const scroller = useRef<HTMLDivElement>(null);
  const stick = useRef(true);

  const setOpen = (v: boolean) => {
    localStorage.setItem("agents.assistant", v ? "open" : "closed");
    setOpenState(v);
  };

  useEffect(() => {
    if (!open) return;
    let alive = true;
    let timer: ReturnType<typeof setTimeout>;
    seq.current = 0;
    setEntries([]);
    async function poll() {
      try {
        const t = await api.assistant(project.id, seq.current);
        if (!alive) return;
        if (t.provider !== provider) {
          onChanged();
          timer = setTimeout(poll, 1000);
          return;
        }
        if (t.seq < seq.current) {
          seq.current = 0;
          setEntries([]);
        } else if (t.entries.length) {
          seq.current = t.seq;
          setEntries((prev) => [...prev, ...t.entries].slice(-600));
          if (t.entries.some((e) => e.kind === "tool_result")) onChanged(); // the board follows along
        }
        setBusy(t.runtime.status === "busy");
        timer = setTimeout(poll, t.runtime.status === "busy" ? 800 : 3000);
      } catch {
        if (alive) timer = setTimeout(poll, 5000);
      }
    }
    poll();
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [project.id, open, provider]);

  useEffect(() => {
    const el = scroller.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  }, [entries, busy]);

  async function send(prompt = text) {
    const msg = prompt.trim();
    if (!msg) return;
    setSending(true);
    try {
      await api.assistantSend(project.id, msg);
      setText("");
      stick.current = true;
      setBusy(true);
    } catch (e) {
      message.error((e as Error).message);
    } finally {
      setSending(false);
    }
  }

  async function reset() {
    await api.assistantReset(project.id);
    seq.current = 0;
    setEntries([]);
    setBusy(false);
  }

  if (!open) {
    return (
      <div className="assistant-collapsed">
        <Tooltip title="Assistant" placement="left">
          <Button type="text" icon={<CommentOutlined />} onClick={() => setOpen(true)} />
        </Tooltip>
        <span className="assistant-collapsed-label" onClick={() => setOpen(true)}>Assistant</span>
      </div>
    );
  }

  return (
    <div className="assistant hl">
      <Flex align="center" gap={6} className="assistant-head">
        <CommentOutlined style={{ color: project.color }} />
        <span style={{ fontWeight: 600, flex: 1 }}>Assistant · {providerName}</span>
        <Popconfirm title="Start a new conversation?" description="The chat is cleared; the configuration stays." okText="New conversation" onConfirm={reset}>
          <Tooltip title="New conversation">
            <Button type="text" size="small" icon={<PlusOutlined />} disabled={!entries.length && !busy} />
          </Tooltip>
        </Popconfirm>
        <Tooltip title="Hide">
          <Button type="text" size="small" icon={<DoubleRightOutlined />} onClick={() => setOpen(false)} />
        </Tooltip>
      </Flex>

      <div
        className="hl-log assistant-log"
        ref={scroller}
        onScroll={(e) => {
          const el = e.currentTarget;
          stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
        }}
      >
        {!available ? (
          <Typography.Paragraph type="secondary" style={{ fontSize: 12.5 }}>
            {providerName} is disabled in Settings → Agents{provider === "claude" ? " or not signed in (Settings → Claude login)" : ""}, so the assistant can't run. Settings → Assistant switches it to the other provider.
          </Typography.Paragraph>
        ) : entries.length === 0 && !busy ? (
          <div className="assistant-empty">
            <Typography.Paragraph type="secondary" style={{ fontSize: 12.5 }}>
              Ask {providerName} about <b>{project.name}</b> or have it set things up: nodes, triggers, schedules, prompts.
              Changes appear on the board right away. It can read the project's files but not edit them or run commands.
            </Typography.Paragraph>
            <Flex vertical gap={6}>
              {SUGGESTIONS.map((s) => (
                <button key={s} className="assistant-suggestion" onClick={() => setText(s)}>{s}</button>
              ))}
            </Flex>
          </div>
        ) : (
          <TranscriptEntries entries={entries} color={project.color} projectId={project.id} conversation={false} />
        )}
        {busy && <div className="hl-meta hl-working" style={{ color: project.color }}>working…</div>}
      </div>

      <Flex gap={6} align="flex-end" className="hl-input">
        <Input.TextArea
          value={text}
          disabled={!available}
          onChange={(e) => setText(e.target.value)}
          autoSize={{ minRows: 1, maxRows: 8 }}
          placeholder={busy ? "Queued after the current answer…" : "Ask or describe a change…"}
          style={{ fontFamily: MONO, fontSize: 12.5 }}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey) {
              e.preventDefault();
              send();
            }
          }}
        />
        {busy ? (
          <Tooltip title="Stop">
            <Button danger icon={<StopOutlined />} onClick={() => api.assistantCancel(project.id)} />
          </Tooltip>
        ) : (
          <Button type="primary" icon={<SendOutlined />} loading={sending} disabled={!available} onClick={() => send()} />
        )}
      </Flex>
    </div>
  );
}
