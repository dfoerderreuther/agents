/**
 * Markdown "live preview" for CodeMirror, in the spirit of Obsidian: the document is rendered styled
 * (headings, emphasis, links, quotes, lists, checkboxes, rules, images), and the lines the cursor or
 * selection touches show their markdown source for editing.
 */
import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { HighlightStyle, syntaxHighlighting, syntaxTree } from "@codemirror/language";
import { languages } from "@codemirror/language-data";
import { type EditorState, type Extension, type Range } from "@codemirror/state";
import { Decoration, type DecorationSet, EditorView, ViewPlugin, type ViewUpdate, WidgetType } from "@codemirror/view";
import { tags as t } from "@lezer/highlight";

/** Turns a link or image target from the document into a URL the browser can load (relative files). */
export type UrlResolver = (target: string) => string | null;

const highlight = HighlightStyle.define([
  { tag: t.heading, fontWeight: "700", color: "#eef1f6" },
  { tag: t.strong, fontWeight: "700", color: "#eef1f6" },
  { tag: t.emphasis, fontStyle: "italic" },
  { tag: t.strikethrough, textDecoration: "line-through", color: "#8a93a5" },
  { tag: t.link, color: "#c8f560" },
  { tag: t.url, color: "#7f8aa0" },
  { tag: t.monospace, fontFamily: "'JetBrains Mono', monospace", fontSize: "0.88em" },
  { tag: t.quote, color: "#aab3c5" },
  { tag: [t.processingInstruction, t.contentSeparator], color: "#5d6576" },
  { tag: t.meta, color: "#5d6576" },
  // fenced code inside markdown
  { tag: t.keyword, color: "#c792ea" },
  { tag: [t.string, t.special(t.string)], color: "#c3e88d" },
  { tag: t.comment, color: "#5d6576", fontStyle: "italic" },
  { tag: [t.number, t.bool, t.null], color: "#f78c6c" },
  { tag: [t.function(t.variableName), t.function(t.propertyName)], color: "#82aaff" },
  { tag: [t.typeName, t.className], color: "#ffcb6b" },
  { tag: t.propertyName, color: "#89ddff" },
  { tag: t.operator, color: "#89ddff" },
]);

const theme = EditorView.theme(
  {
    "&": { backgroundColor: "transparent", color: "#d6dbe4", height: "100%", fontSize: "14.5px" },
    ".cm-scroller": { fontFamily: "Inter, system-ui, sans-serif", lineHeight: "1.65" },
    ".cm-content": { maxWidth: "860px", padding: "18px 28px 40vh", caretColor: "#c8f560" },
    "&.cm-focused": { outline: "none" },
    ".cm-cursor": { borderLeftColor: "#c8f560", borderLeftWidth: "2px" },
    "&.cm-focused .cm-selectionBackground, .cm-selectionBackground, ::selection": { backgroundColor: "rgb(200 245 96 / 0.18) !important" },
    ".cm-activeLine": { backgroundColor: "transparent" },
    ".cm-gutters": { display: "none" },
    ".cm-lp-h1": { fontSize: "1.75em", lineHeight: "1.3", paddingTop: "0.5em" },
    ".cm-lp-h2": { fontSize: "1.45em", lineHeight: "1.3", paddingTop: "0.45em" },
    ".cm-lp-h3": { fontSize: "1.22em", paddingTop: "0.35em" },
    ".cm-lp-h4, .cm-lp-h5, .cm-lp-h6": { fontSize: "1.05em", paddingTop: "0.25em" },
    ".cm-lp-quote": { borderLeft: "3px solid #3a4150", paddingLeft: "14px !important", color: "#aab3c5" },
    ".cm-lp-code": { fontFamily: "'JetBrains Mono', monospace", fontSize: "0.86em", backgroundColor: "#151922", paddingLeft: "14px !important" },
    ".cm-lp-code-first": { borderTopLeftRadius: "6px", borderTopRightRadius: "6px" },
    ".cm-lp-code-last": { borderBottomLeftRadius: "6px", borderBottomRightRadius: "6px" },
    ".cm-lp-fence": { color: "#5d6576" },
    ".cm-lp-inline-code": { backgroundColor: "#1b2029", borderRadius: "4px", padding: "1px 4px" },
    ".cm-lp-link": { color: "#c8f560", textDecoration: "underline", textDecorationColor: "rgb(200 245 96 / 0.4)", cursor: "pointer" },
    ".cm-lp-front": { fontFamily: "'JetBrains Mono', monospace", fontSize: "0.82em", color: "#7f8aa0", backgroundColor: "#12151c" },
    ".cm-lp-front *": { fontWeight: "400 !important", color: "#7f8aa0 !important", fontSize: "inherit !important" },
    ".cm-lp-bullet": { color: "#c8f560", padding: "0 0.35em 0 0.1em" },
    ".cm-lp-check": { verticalAlign: "middle", margin: "0 0.4em 0 0.1em", accentColor: "#c8f560", cursor: "pointer" },
    ".cm-lp-done": { textDecoration: "line-through", color: "#7f8aa0" },
    ".cm-lp-hr": { display: "inline-block", width: "100%", height: "1px", backgroundColor: "#2a303c", verticalAlign: "middle" },
    ".cm-lp-img": { maxWidth: "100%", maxHeight: "420px", borderRadius: "6px", display: "block", margin: "6px 0" },
  },
  { dark: true },
);

class BulletWidget extends WidgetType {
  eq() {
    return true;
  }
  toDOM() {
    const s = document.createElement("span");
    s.className = "cm-lp-bullet";
    s.textContent = "•";
    return s;
  }
}

class CheckboxWidget extends WidgetType {
  constructor(readonly checked: boolean, readonly pos: number) {
    super();
  }
  eq(o: CheckboxWidget) {
    return o.checked === this.checked && o.pos === this.pos;
  }
  toDOM(view: EditorView) {
    const box = document.createElement("input");
    box.type = "checkbox";
    box.className = "cm-lp-check";
    box.checked = this.checked;
    box.addEventListener("mousedown", (e) => e.preventDefault()); // keep the cursor where it is
    box.addEventListener("click", (e) => {
      e.preventDefault();
      view.dispatch({ changes: { from: this.pos + 1, to: this.pos + 2, insert: this.checked ? " " : "x" } });
    });
    return box;
  }
  ignoreEvent() {
    return true;
  }
}

class RuleWidget extends WidgetType {
  eq() {
    return true;
  }
  toDOM() {
    const s = document.createElement("span");
    s.className = "cm-lp-hr";
    return s;
  }
}

class ImageWidget extends WidgetType {
  constructor(readonly src: string, readonly alt: string) {
    super();
  }
  eq(o: ImageWidget) {
    return o.src === this.src && o.alt === this.alt;
  }
  toDOM() {
    const img = document.createElement("img");
    img.className = "cm-lp-img";
    img.src = this.src;
    img.alt = this.alt;
    return img;
  }
}

const hide = Decoration.replace({});
const line = (cls: string) => Decoration.line({ class: cls });
const mark = (cls: string) => Decoration.mark({ class: cls });

/** Lines (numbers) that show their source: those the selection touches, while the editor has focus. */
function activeLines(view: EditorView): Set<number> {
  const out = new Set<number>();
  if (!view.hasFocus) return out;
  for (const r of view.state.selection.ranges) {
    const a = view.state.doc.lineAt(r.from).number;
    const b = view.state.doc.lineAt(r.to).number;
    for (let n = a; n <= b; n++) out.add(n);
  }
  return out;
}

function frontMatterEnd(state: EditorState): number {
  const doc = state.doc;
  if (doc.lines < 2 || doc.line(1).text !== "---") return 0;
  for (let n = 2; n <= Math.min(doc.lines, 200); n++) if (doc.line(n).text === "---") return n;
  return 0;
}

function build(view: EditorView, resolve: UrlResolver | undefined): DecorationSet {
  const { state } = view;
  const doc = state.doc;
  const active = activeLines(view);
  const isActive = (from: number, to: number) => {
    for (let n = doc.lineAt(from).number; n <= doc.lineAt(to).number; n++) if (active.has(n)) return true;
    return false;
  };
  const decos: Range<Decoration>[] = [];
  const front = frontMatterEnd(state);
  for (let n = 1; n <= front; n++) decos.push(line("cm-lp-front").range(doc.line(n).from));

  for (const { from, to } of view.visibleRanges) {
    syntaxTree(state).iterate({
      from,
      to,
      enter: (node) => {
        const name = node.name;
        if (front && node.from < doc.line(front).to) return; // front matter stays as it is
        const heading = /^ATXHeading(\d)$/.exec(name);
        if (heading) {
          decos.push(line(`cm-lp-h${heading[1]}`).range(doc.lineAt(node.from).from));
          return;
        }
        switch (name) {
          case "HeaderMark": {
            if (isActive(node.from, node.to)) break;
            const parent = node.node.parent?.name ?? "";
            if (!parent.startsWith("ATXHeading")) break;
            // the mark and the space after it
            const end = doc.sliceString(node.to, node.to + 1) === " " ? node.to + 1 : node.to;
            if (node.from === doc.lineAt(node.from).from) decos.push(hide.range(node.from, end));
            else decos.push(hide.range(node.from > 0 && doc.sliceString(node.from - 1, node.from) === " " ? node.from - 1 : node.from, node.to));
            break;
          }
          case "EmphasisMark":
          case "StrikethroughMark":
          case "CodeMark": {
            const parent = node.node.parent?.name;
            if (parent === "FencedCode") break;
            if (!isActive(node.from, node.to)) decos.push(hide.range(node.from, node.to));
            break;
          }
          case "InlineCode":
            decos.push(mark("cm-lp-inline-code").range(node.from, node.to));
            break;
          case "Link": {
            if (isActive(node.from, node.to)) {
              decos.push(mark("cm-lp-link").range(node.from, node.to));
              break;
            }
            const marks = node.node.getChildren("LinkMark");
            const url = node.node.getChild("URL");
            if (marks.length >= 2) {
              // [text](url): show only the text
              decos.push(hide.range(marks[0].from, marks[0].to));
              decos.push(mark("cm-lp-link").range(marks[0].to, marks[1].from));
              decos.push(hide.range(marks[1].from, node.to));
            } else if (url) {
              decos.push(mark("cm-lp-link").range(url.from, url.to));
            }
            return false;
          }
          case "URL":
            if (node.node.parent?.name === "Autolink" || !node.node.parent || node.node.parent.name === "Paragraph") {
              decos.push(mark("cm-lp-link").range(node.from, node.to));
            }
            break;
          case "Image": {
            if (isActive(node.from, node.to)) break;
            const url = node.node.getChild("URL");
            const src = url ? (resolve?.(doc.sliceString(url.from, url.to)) ?? null) : null;
            if (src) {
              const marks = node.node.getChildren("LinkMark");
              const alt = marks.length >= 2 ? doc.sliceString(marks[0].to, marks[1].from) : "";
              decos.push(Decoration.replace({ widget: new ImageWidget(src, alt) }).range(node.from, node.to));
            }
            return false;
          }
          case "Blockquote":
            for (let n = doc.lineAt(node.from).number; n <= doc.lineAt(node.to).number; n++) decos.push(line("cm-lp-quote").range(doc.line(n).from));
            break;
          case "QuoteMark":
            if (!isActive(node.from, node.to)) {
              const end = doc.sliceString(node.to, node.to + 1) === " " ? node.to + 1 : node.to;
              decos.push(hide.range(node.from, end));
            }
            break;
          case "ListMark": {
            if (isActive(node.from, node.to)) break;
            const text = doc.sliceString(node.from, node.to);
            const item = node.node.parent;
            const isTask = item?.getChild("Task") != null;
            if (isTask) {
              const end = doc.sliceString(node.to, node.to + 1) === " " ? node.to + 1 : node.to;
              decos.push(hide.range(node.from, end));
            } else if (/^[-*+]$/.test(text)) {
              decos.push(Decoration.replace({ widget: new BulletWidget() }).range(node.from, node.to));
            }
            break;
          }
          case "TaskMarker": {
            const checked = /x/i.test(doc.sliceString(node.from, node.to));
            if (checked) {
              const task = node.node.parent;
              if (task && node.to + 1 < task.to) decos.push(mark("cm-lp-done").range(node.to + 1, task.to));
            }
            if (!isActive(node.from, node.to)) decos.push(Decoration.replace({ widget: new CheckboxWidget(checked, node.from) }).range(node.from, node.to));
            break;
          }
          case "HorizontalRule":
            if (!isActive(node.from, node.to)) decos.push(Decoration.replace({ widget: new RuleWidget() }).range(node.from, node.to));
            break;
          case "FencedCode": {
            const a = doc.lineAt(node.from).number;
            const b = doc.lineAt(node.to).number;
            const open = !isActive(node.from, node.to);
            for (let n = a; n <= b; n++) {
              const cls = ["cm-lp-code", n === a ? "cm-lp-code-first" : "", n === b ? "cm-lp-code-last" : "", (n === a || n === b) && open ? "cm-lp-fence" : ""];
              decos.push(line(cls.filter(Boolean).join(" ")).range(doc.line(n).from));
            }
            break;
          }
        }
      },
    });
  }
  return Decoration.set(decos, true);
}

function livePlugin(resolve: UrlResolver | undefined) {
  return ViewPlugin.fromClass(
    class {
      decorations: DecorationSet;
      constructor(view: EditorView) {
        this.decorations = build(view, resolve);
      }
      update(u: ViewUpdate) {
        if (u.docChanged || u.viewportChanged || u.selectionSet || u.focusChanged || syntaxTree(u.startState) !== syntaxTree(u.state)) {
          this.decorations = build(u.view, resolve);
        }
      }
    },
    { decorations: (v) => v.decorations },
  );
}

/** Cmd/Ctrl+click on a link opens it in a new tab. */
function linkClicks(resolve: UrlResolver | undefined) {
  return EditorView.domEventHandlers({
    mousedown(e, view) {
      if (!(e.metaKey || e.ctrlKey)) return false;
      const pos = view.posAtCoords({ x: e.clientX, y: e.clientY });
      if (pos == null) return false;
      let node = syntaxTree(view.state).resolveInner(pos, 1);
      while (node && node.name !== "Link" && node.name !== "URL" && node.name !== "Autolink" && node.parent) node = node.parent;
      const urlNode = node.name === "URL" ? node : node.getChild("URL");
      if (!urlNode) return false;
      const target = view.state.doc.sliceString(urlNode.from, urlNode.to);
      const href = /^https?:\/\//i.test(target) ? target : resolve?.(target);
      if (!href) return false;
      e.preventDefault();
      window.open(href, "_blank", "noopener");
      return true;
    },
  });
}

/** The markdown editor: styled; live = hide markdown syntax except where the cursor is. */
export function markdownEditor(opts: { live: boolean; resolve?: UrlResolver }): Extension[] {
  return [
    markdown({ base: markdownLanguage, codeLanguages: languages }),
    syntaxHighlighting(highlight),
    theme,
    EditorView.lineWrapping,
    linkClicks(opts.resolve),
    ...(opts.live ? [livePlugin(opts.resolve)] : []),
  ];
}
