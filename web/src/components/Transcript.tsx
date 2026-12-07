import { useEffect, useRef, useState } from "react";
import { App, Button, Flex, Input, Popconfirm, Tooltip, Typography } from "antd";
import { CheckCircleFilled, CloseCircleFilled, PlusOutlined, SendOutlined, StopOutlined, ToolOutlined } from "@ant-design/icons";
import { api, type Agent, type TranscriptEntry } from "../lib/api";
import { clockTime } from "../lib/format";
import { C, MONO } from "../theme";

interface Props {
  agent: Agent;
  onChange: () => void;
}

/** Live transcript of a headless agent: prompts, replies, tool calls, results; plus a prompt box. */
export default function Transcript({ agent, onChange }: Props) {
  const openrouter = agent.mode === "openrouter";
  const { message } = App.useApp();
  const [entries, setEntries] = useState<TranscriptEntry[]>([]);
  const [busy, setBusy] = useState(agent.runtime.status === "busy");
  const [text, setText] = useState("");
  const [sending, setSending] = useState(false);
  const seq = useRef(0);
  const scroller = useRef<HTMLDivElement>(null);
  const stick = useRef(true);

  useEffect(() => {
    let alive = true;
    let timer: ReturnType<typeof setTimeout>;
    seq.current = 0;
    setEntries([]);
    async function poll() {
      try {
        const t = await api.transcript(agent.id, seq.current);
        if (!alive) return;
        if (t.seq < seq.current) {
          // Transcript was cleared: reload from the start.
          seq.current = 0;
          setEntries([]);
        } else if (t.entries.length) {
          seq.current = t.seq;
          setEntries((prev) => [...prev, ...t.entries].slice(-1000));
        }
        setBusy((was) => {
          const now = t.runtime.status === "busy";
          if (was !== now) onChange();
          return now;
        });
        timer = setTimeout(poll, t.runtime.status === "busy" ? 800 : 2500);
      } catch {
        if (alive) timer = setTimeout(poll, 5000);
      }
    }
    poll();
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [agent.id]);

  useEffect(() => {
    const el = scroller.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  }, [entries]);

  async function send() {
    const prompt = text.trim();
    if (!prompt) return;
    setSending(true);
    try {
      await api.prompt(agent.id, prompt);
      setText("");
      stick.current = true;
      setBusy(true);
    } catch (e) {
      message.error((e as Error).message);
    } finally {
      setSending(false);
    }
  }


  return (
    <div className="hl">
      <div
        className="hl-log"
        ref={scroller}
        onScroll={(e) => {
          const el = e.currentTarget;
          stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
        }}
      >
        {entries.length === 0 && (
          <div className="term-empty">
            <div>
              <div className="mono" style={{ color: "#c3c8d3", marginBottom: 6 }}>
                <span style={{ color: agent.color }}>{openrouter ? "▸" : "$"}</span> {openrouter ? agent.model ?? "no model" : agent.mode === "github" ? "copilot -p" : "claude -p"}
              </div>
              <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                {openrouter
                  ? `OpenRouter agent. Each prompt (typed, scheduled or from a trigger) is one generation; the ${agent.output} is saved to ./${agent.output_folder}.`
                  : "Headless agent. Each prompt (typed, scheduled or from a trigger) is one run."}
              </Typography.Text>
            </div>
          </div>
        )}
        <TranscriptEntries entries={entries} color={agent.color} projectId={agent.project_id} conversation={!openrouter} />
        {busy && <div className="hl-meta hl-working" style={{ color: agent.color }}>working…</div>}
      </div>
      <Flex gap={8} align="flex-end" className="hl-input">
        <Input.TextArea
          value={text}
          onChange={(e) => setText(e.target.value)}
          autoSize={{ minRows: 1, maxRows: 6 }}
          placeholder={busy ? "Queued after the current run…" : `Prompt ${agent.name}…  (Enter to send, Shift+Enter for a new line)`}
          style={{ fontFamily: MONO, fontSize: 13 }}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey) {
              e.preventDefault();
              send();
            }
          }}
        />
        <Button type="primary" icon={<SendOutlined />} loading={sending} onClick={send} />
        {busy ? (
          <Tooltip title="Cancel the current run">
            <Button danger icon={<StopOutlined />} onClick={() => api.cancel(agent.id).then(onChange)} />
          </Tooltip>
        ) : (
          agent.keep_conversation && (
            <Popconfirm title="Start a new conversation?" description="The next prompt starts without the earlier context." okText="New conversation"
              onConfirm={() => api.newConversation(agent.id).then(onChange)}>
              <Tooltip title="New conversation">
                <Button icon={<PlusOutlined />} />
              </Tooltip>
            </Popconfirm>
          )
        )}
      </Flex>
    </div>
  );
}

function summarize(input: string): string {
  try {
    const v = JSON.parse(input) as Record<string, unknown>;
    const s = v.command ?? v.file_path ?? v.pattern ?? v.path ?? v.url ?? v.description ?? Object.values(v)[0];
    return typeof s === "string" ? s.split("\n")[0].slice(0, 120) : "";
  } catch {
    return input.slice(0, 120);
  }
}

/** Prompts, replies, tool calls, files and results of headless runs (agents and the assistant). */
export function TranscriptEntries({ entries, color, projectId, conversation = true }: {
  entries: TranscriptEntry[];
  color: string;
  projectId: string;
  /** Show "new / continues conversation" on prompts. */
  conversation?: boolean;
}) {
  const results = new Map(entries.filter((e) => e.kind === "tool_result").map((e) => [(e as { id: string }).id, e]));
  return (
    <>
        {entries.map((e) => {
          switch (e.kind) {
            case "prompt":
              return (
                <div key={e.seq} className="hl-prompt" style={{ borderColor: color }}>
                  <div className="hl-meta">
                    {clockTime(e.at)} · {e.source === "manual" ? "you" : e.source}
                    {!conversation ? "" : e.resumed ? " · continues conversation" : " · new conversation"}
                  </div>
                  <div className="hl-text">{e.text}</div>
                </div>
              );
            case "text":
              return <div key={e.seq} className="hl-text hl-reply">{e.text}</div>;
            case "tool": {
              const r = results.get(e.id) as Extract<TranscriptEntry, { kind: "tool_result" }> | undefined;
              return (
                <details key={e.seq} className="hl-tool">
                  <summary>
                    <ToolOutlined style={{ color: r?.error ? C.dead : C.muted }} /> <b>{toolName(e.name)}</b>{" "}
                    <span className="hl-tool-input">{summarize(e.input)}</span>
                  </summary>
                  <pre>{e.input}</pre>
                  {r && <pre className={r.error ? "err" : undefined}>{r.text || "(no output)"}</pre>}
                </details>
              );
            }
            case "tool_result":
              return null;
            case "result":
              return (
                <div key={e.seq} className="hl-result" style={{ color: e.ok ? C.idle : C.dead }}>
                  {e.ok ? <CheckCircleFilled /> : <CloseCircleFilled />} {e.ok ? "done" : e.subtype}
                  {e.duration_ms != null && <span> · {(e.duration_ms / 1000).toFixed(1)}s</span>}
                  {e.turns != null && <span> · {e.turns} turns</span>}
                  {e.cost_usd != null && <span> · ${e.cost_usd.toFixed(3)}</span>}
                  {e.denied.length > 0 && (
                    <Tooltip title="Not allowed by the agent's permission mode / allowed tools. Adjust them in Configure.">
                      <span style={{ color: C.busy }}> · denied: {[...new Set(e.denied)].join(", ")}</span>
                    </Tooltip>
                  )}
                </div>
              );
            case "error":
              return <div key={e.seq} className="hl-error">{e.text}</div>;
            case "info":
              return <div key={e.seq} className="hl-meta">{e.text}</div>;
            case "file": {
              const url = api.rawUrl(projectId, e.path);
              return (
                <div key={e.seq} className="hl-file">
                  {e.mime.startsWith("image/") && e.mime !== "image/svg+xml" ? (
                    <a href={url} target="_blank" rel="noreferrer"><img src={url} alt={e.path} /></a>
                  ) : e.mime.startsWith("video/") ? (
                    <video src={url} controls preload="metadata" />
                  ) : null}
                  <a className="mono" href={api.rawUrl(projectId, e.path, true)}>{e.path}</a>
                  <span className="hl-meta"> · {(e.size / 1024).toFixed(e.size < 10240 ? 1 : 0)} KB</span>
                </div>
              );
            }
          }
        })}
    </>
  );
}

/** mcp__agents__create_node -> create_node */
function toolName(name: string): string {
  return name.startsWith("mcp__") ? name.split("__").slice(2).join("__") || name : name;
}
