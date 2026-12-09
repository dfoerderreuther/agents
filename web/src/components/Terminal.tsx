import { useEffect, useRef, useState } from "react";
import { Terminal as XTerm } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { handleTerminalKey } from "../lib/terminalKeys";

interface Props {
  agentId: string;
  accent: string;
  /** Changes whenever a new process is started, forcing a reconnect. */
  sessionKey: number | null;
  multiline?: boolean;
  /** Alternate authenticated PTY endpoint, e.g. a project-root shell. */
  socketPath?: string;
}

type Conn = "connecting" | "open" | "closed";

export default function Terminal({ agentId, accent, sessionKey, multiline = false, socketPath }: Props) {
  const host = useRef<HTMLDivElement>(null);
  const termRef = useRef<XTerm | null>(null);
  const [conn, setConn] = useState<Conn>("connecting");

  useEffect(() => {
    if (!host.current) return;
    setConn("connecting");
    const term = new XTerm({
      fontFamily: '"JetBrains Mono", ui-monospace, Menlo, monospace',
      fontSize: 13,
      lineHeight: 1.2,
      cursorBlink: true,
      scrollback: 10000,
      allowProposedApi: true,
      macOptionIsMeta: true,
      theme: {
        background: "#0b0d11",
        foreground: "#e7e9ee",
        cursor: accent,
        cursorAccent: "#0b0d11",
        selectionBackground: "#d4ff5c44",
        black: "#1c212b", brightBlack: "#6b7487",
        red: "#ff6b6b", brightRed: "#ff8f8f",
        green: "#5cf2a5", brightGreen: "#8af7c0",
        yellow: "#ffb84d", brightYellow: "#ffd28a",
        blue: "#7c9cff", brightBlue: "#a5bbff",
        magenta: "#b18cff", brightMagenta: "#cbb2ff",
        cyan: "#4dd8ff", brightCyan: "#8ae6ff",
        white: "#c3c8d3", brightWhite: "#ffffff",
      },
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.loadAddon(new WebLinksAddon());
    term.open(host.current);
    termRef.current = term;

    const proto = location.protocol === "https:" ? "wss" : "ws";
    const ws = new WebSocket(`${proto}://${location.host}${socketPath ?? `/ws/agents/${agentId}/terminal`}`);
    ws.binaryType = "arraybuffer";

    const send = (msg: object) => ws.readyState === WebSocket.OPEN && ws.send(JSON.stringify(msg));
    term.attachCustomKeyEventHandler((event) =>
      handleTerminalKey(event, (data) => send({ type: "input", data }), multiline));
    const sendSize = () => send({ type: "resize", cols: term.cols, rows: term.rows });

    const doFit = () => {
      try {
        fit.fit();
      } catch {
        /* host not laid out yet */
      }
    };

    ws.onopen = () => {
      setConn("open");
      doFit();
      sendSize();
      term.focus();
    };
    ws.onmessage = (ev) => {
      if (typeof ev.data === "string") return; // control message (exit); text already in stream
      term.write(new Uint8Array(ev.data));
    };
    ws.onclose = () => setConn("closed");

    const onData = term.onData((data) => send({ type: "input", data }));
    const onResize = term.onResize(sendSize);

    let raf = 0;
    const ro = new ResizeObserver(() => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(doFit);
    });
    ro.observe(host.current);
    doFit();

    return () => {
      ro.disconnect();
      cancelAnimationFrame(raf);
      onData.dispose();
      onResize.dispose();
      ws.close();
      term.dispose();
      termRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [agentId, sessionKey, multiline, socketPath]);

  useEffect(() => {
    const t = termRef.current;
    if (t) t.options.theme = { ...t.options.theme, cursor: accent };
  }, [accent]);

  return (
    <div style={{ position: "relative", width: "100%", height: "100%" }}>
      <div ref={host} style={{ width: "100%", height: "100%" }} />
      {conn !== "open" && (
        <div
          className="mono"
          style={{ position: "absolute", right: 12, top: 8, fontSize: 10, letterSpacing: "0.14em", textTransform: "uppercase", color: "#5d6576", pointerEvents: "none" }}
        >
          {conn === "connecting" ? "connecting…" : "disconnected"}
        </div>
      )}
    </div>
  );
}
