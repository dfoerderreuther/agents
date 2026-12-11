import { useEffect, useMemo, useState } from "react";
import { App, Button, Flex, Segmented, Spin, Tooltip, Typography } from "antd";
import { DownloadOutlined, SaveOutlined, UndoOutlined } from "@ant-design/icons";
import CodeMirror from "@uiw/react-codemirror";
import { EditorView } from "@codemirror/view";
import { oneDark } from "@codemirror/theme-one-dark";
import { LanguageDescription, type LanguageSupport } from "@codemirror/language";
import { languages } from "@codemirror/language-data";
import MDEditor from "@uiw/react-md-editor";
import rehypeSanitize from "rehype-sanitize";
import remarkBreaks from "remark-breaks";
import { api, type FileContent } from "../lib/api";
import { relTime } from "../lib/format";

interface Props {
  project: string;
  path: string;
  ensureReadme?: boolean;
  /** Reports unsaved changes, so the browser can ask before switching files. */
  onDirty: (dirty: boolean) => void;
}

const MARKDOWN = /\.(md|markdown|mdx)$/i;

function formatSize(n: number) {
  return n < 1024 ? `${n} B` : n < 1024 * 1024 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`;
}

/** Right side of the file browser: markdown editor, code editor with highlighting, image or download. */
export default function FileViewer({ project, path, ensureReadme = false, onDirty }: Props) {
  const { message, modal } = App.useApp();
  const [file, setFile] = useState<FileContent | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [text, setText] = useState("");
  const [saving, setSaving] = useState(false);
  const [lang, setLang] = useState<LanguageSupport | null>(null);
  const [mdMode, setMdMode] = useState<"preview" | "live" | "edit">("preview");
  const dirty = file?.text != null && text !== file.text;

  async function load() {
    setError(null);
    try {
      const f = await (ensureReadme ? api.openReadme(project) : api.readFile(project, path));
      setFile(f);
      setText(f.text ?? "");
    } catch (e) {
      setError((e as Error).message);
    }
  }

  useEffect(() => {
    setFile(null);
    setLang(null);
    setMdMode("preview");
    load();
    // Syntax highlighting by file name, loaded on demand (bundled, no CDN).
    const desc = LanguageDescription.matchFilename(languages, path.split("/").pop() ?? "");
    let alive = true;
    desc?.load().then((l) => alive && setLang(l)).catch(() => {});
    return () => {
      alive = false;
    };
  }, [project, path, ensureReadme]);

  useEffect(() => {
    onDirty(dirty);
  }, [dirty]);

  async function save(force = false) {
    if (!file) return;
    setSaving(true);
    try {
      const entry = await api.writeFile(project, path, text, force ? null : file.mtime);
      setFile({ ...file, text, mtime: entry.mtime ?? file.mtime, size: entry.size ?? file.size });
      message.success("Saved");
    } catch (e) {
      if ((e as { status?: number }).status === 409) {
        modal.confirm({
          title: "The file changed on disk",
          content: "Someone (maybe an agent) changed it since you opened it. Overwrite it with your version, or keep theirs?",
          okText: "Overwrite",
          okButtonProps: { danger: true },
          cancelText: "Keep theirs",
          onOk: () => save(true),
          onCancel: () => load(),
        });
      } else {
        message.error((e as Error).message);
      }
    } finally {
      setSaving(false);
    }
  }

  // Cmd/Ctrl+S saves.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key === "s") {
        e.preventDefault();
        if (dirty) save();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  const extensions = useMemo(() => [EditorView.lineWrapping, ...(lang ? [lang] : [])], [lang]);

  if (error) return <div className="fb-empty"><Typography.Text type="danger">{error}</Typography.Text></div>;
  if (!file) return <div className="fb-empty"><Spin /></div>;

  const isMd = MARKDOWN.test(file.name);
  const isImage = file.mime.startsWith("image/") && file.mime !== "image/svg+xml";

  const header = (
    <Flex align="center" gap={10} className="fb-viewer-head">
      <span className="mono" style={{ fontSize: 12.5, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }} title={file.path}>{file.path}</span>
      {dirty && <span className="fb-dirty">● unsaved</span>}
      <Typography.Text type="secondary" style={{ fontSize: 11.5, whiteSpace: "nowrap" }}>
        {formatSize(file.size)} · {relTime(file.mtime)}
      </Typography.Text>
      <div style={{ flex: 1 }} />
      {isMd && file.text != null && (
        <Segmented size="small" value={mdMode} onChange={(v) => setMdMode(v as typeof mdMode)}
          options={[{ value: "preview", label: "Preview" }, { value: "live", label: "Split" }, { value: "edit", label: "Edit" }]} />
      )}
      {file.text != null && (
        <>
          <Tooltip title="Discard changes">
            <Button size="small" type="text" icon={<UndoOutlined />} disabled={!dirty} onClick={() => setText(file.text ?? "")} />
          </Tooltip>
          <Tooltip title="Save (⌘S)">
            <Button size="small" type={dirty ? "primary" : "default"} icon={<SaveOutlined />} loading={saving} disabled={!dirty} onClick={() => save()}>Save</Button>
          </Tooltip>
        </>
      )}
      <Tooltip title="Download">
        <Button size="small" type="text" icon={<DownloadOutlined />} href={api.rawUrl(project, path, true)} />
      </Tooltip>
    </Flex>
  );

  let body: React.ReactNode;
  if (isImage) {
    body = <div className="fb-image"><img src={api.rawUrl(project, path)} alt={file.name} /></div>;
  } else if (file.text == null) {
    body = (
      <div className="fb-empty">
        <div style={{ textAlign: "center" }}>
          <div>{file.too_large ? "This file is too large to show (over 2 MB)." : "Binary file, no preview."}</div>
          <Button style={{ marginTop: 12 }} icon={<DownloadOutlined />} href={api.rawUrl(project, path, true)}>Download</Button>
        </div>
      </div>
    );
  } else if (isMd) {
    body = (
      <div data-color-mode="dark" className="fb-md">
        <MDEditor
          value={text}
          onChange={(v) => setText(v ?? "")}
          preview={mdMode}
          height="100%"
          visibleDragbar={false}
          hideToolbar={mdMode === "preview"}
          // remark-breaks: a single newline is a line break (like GitHub comments), so
          // line-per-item files such as lists of names don't collapse into one paragraph.
          previewOptions={{ remarkPlugins: [remarkBreaks], rehypePlugins: [[rehypeSanitize]] }}
          components={{ preview: (source) => <MdPreview source={source} /> }}
        />
      </div>
    );
  } else {
    body = (
      <CodeMirror
        className="fb-code"
        value={text}
        onChange={setText}
        theme={oneDark}
        extensions={extensions}
        height="100%"
        basicSetup={{ foldGutter: true, highlightActiveLine: true }}
      />
    );
  }

  return (
    <div className="fb-viewer">
      {header}
      <div className="fb-viewer-body">{body}</div>
    </div>
  );
}

/** Front matter (--- key: value ---) shown as a small table above the rendered markdown. */
function splitFrontMatter(source: string): { meta: [string, string][]; body: string } {
  const m = source.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?/);
  if (!m) return { meta: [], body: source };
  const meta: [string, string][] = [];
  for (const line of m[1].split(/\r?\n/)) {
    const kv = line.match(/^([A-Za-z0-9_-]+):\s*(.*)$/);
    if (kv) meta.push([kv[1], kv[2].replace(/^['"]|['"]$/g, "")]);
  }
  return { meta, body: source.slice(m[0].length) };
}

function MdPreview({ source }: { source: string }) {
  const { meta, body } = splitFrontMatter(source);
  return (
    <div className="wmde-markdown-var">
      {meta.length > 0 && (
        <table className="md-front-matter">
          <tbody>
            {meta.map(([k, v]) => (
              <tr key={k}><th>{k}</th><td>{v}</td></tr>
            ))}
          </tbody>
        </table>
      )}
      <MDEditor.Markdown source={body} remarkPlugins={[remarkBreaks]} rehypePlugins={[[rehypeSanitize]]} style={{ background: "transparent" }} />
    </div>
  );
}
