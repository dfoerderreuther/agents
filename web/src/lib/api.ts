export type Status = "stopped" | "idle" | "busy" | "exited";
/** terminal: claude in a terminal · headless: claude -p per prompt · github_terminal: copilot in a terminal · github: copilot per prompt · shell: a plain shell (optional startup command)
 *  · openrouter: one OpenRouter API call per prompt (text, image or video, saved as a file) */
export type AgentMode = "terminal" | "headless" | "shell" | "openrouter" | "github" | "github_terminal";
export type AssistantProvider = "claude" | "github";
export type OpenRouterOutput = "text" | "image" | "video";

/** One run per prompt with a transcript instead of a terminal. */
export const runsPerPrompt = (a: { mode: AgentMode }) => a.mode === "headless" || a.mode === "openrouter" || a.mode === "github";
export const isGitHubAgent = (a: { mode: AgentMode }) => a.mode === "github" || a.mode === "github_terminal";

/** A way to start a new project (e.g. from a GitHub repository); the assistant then sets it up. */
export interface Kickstart {
  id: string;
  title: string;
  description: string;
  fields: { name: string; label: string; placeholder?: string }[];
}

export interface OpenRouterModel {
  id: string;
  name: string;
  description: string;
  price: string | null;
  inputs: string[];
  options: { aspect_ratio?: string[]; resolution?: string[]; duration?: string[] };
}
export type PermissionMode = "acceptEdits" | "auto" | "dontAsk" | "plan" | "bypassPermissions";

export type TranscriptEntry = { seq: number; at: number } & (
  | { kind: "prompt"; text: string; source: string; resumed: boolean }
  | { kind: "text" | "info" | "error"; text: string }
  | { kind: "tool"; name: string; id: string; input: string }
  | { kind: "tool_result"; id: string; text: string; error: boolean }
  | { kind: "file"; path: string; mime: string; size: number }
  | { kind: "result"; ok: boolean; subtype: string; text: string; cost_usd: number | null; duration_ms: number | null; turns: number | null; denied: string[] }
);

export interface Transcript {
  entries: TranscriptEntry[];
  seq: number;
  runtime: Agent["runtime"];
  last_run: Agent["last_run"];
  session: string | null;
}

/** A runnable agent or shell. Configured in <project>/.agentsproject/<slug>/. */
export interface Agent {
  id: string;
  /** Folder name in .agentsproject, derived from the name ("My Ägent" -> my-aegent). */
  slug: string;
  kind: "agent" | "shell";
  name: string;
  color: string;
  /** Working folder relative to the project folder ("." = the project folder). */
  workdir: string;
  home_dir: string;
  command: string;
  shutdown_command?: string;
  open_url?: string;
  autostart: boolean;
  collapsed: boolean;
  /** prompt.md: the default prompt (Run button, triggers without their own prompt). */
  prompt: string;
  /** Shells: a service keeps running (dev server); a job runs its command and finishes. */
  run: "service" | "job" | null;
  position: number;
  project_id: string;
  board_x: number | null;
  board_y: number | null;
  /** Board group; board_x/board_y are relative to the group while set. */
  group_id: string | null;
  /** Headless modes and OpenRouter use transcripts; terminal modes use xterm. */
  mode: AgentMode;
  permission_mode: PermissionMode;
  allowed_tools: string | null;
  keep_conversation: boolean;
  claude_session: string | null;
  copilot_session: string | null;
  /** Passed as --model unless the command sets one; null = claude's default. */
  model: string | null;
  /** Push notification when waiting for input. "auto": only scheduled or triggered agents. */
  notify_input: "auto" | "on" | "off";
  /** OpenRouter agents: what a run produces, where it is saved (relative to the working folder), which key. */
  output?: OpenRouterOutput;
  /** system.md. OpenRouter: the system prompt of every run. Claude agents: the intro, appended to
   *  Claude's system prompt (who it is, what to ask for, what the result is and where it goes). */
  system?: string;
  /** Terminal agent with an intro: it opens the conversation when the session starts. */
  greet?: boolean;
  /** Claude agent: its own project tab next to Inbox (an input point, e.g. a change-request interviewer). */
  show_tab?: boolean;
  output_folder?: string;
  api_key?: string | null;
  aspect_ratio?: string | null;
  resolution?: string | null;
  duration?: number | null;
  runtime: {
    status: Status;
    started_at: number | null;
    exit_code: number | null;
    last_output_at: number | null;
  };
  next_run: number | null;
  last_run: { at: number; source: string; result: string } | null;
  health?: Health | null;
  telemetry: {
    model: string | null;
    context_pct: number | null;
    context_size: number | null;
    cost_usd: number | null;
    updated_at: number;
  } | null;
}

export type TriggerWhen = "after" | "schedule" | "watch" | "inbox";

/** A trigger node: when something happens, prompt (or start) its target nodes. */
/** Health check: a node running past its project's limit, or a trigger whose follow-up didn't run. */
export interface Health {
  kind: "long_run" | "follow_up";
  message: string;
  since: number;
}

/** A "To inbox" node (an "after" trigger without targets): files its source's documents into the inbox. */
export interface ToInbox {
  /** The item type the documents get, e.g. change-request. */
  type: string;
  /** What a reviewer can do with an item: each moves the file to its folder. */
  actions: InboxAction[];
}

export interface Trigger {
  health?: Health | null;
  to_inbox?: ToInbox | null;
  id: string;
  slug: string;
  kind: "trigger";
  name: string;
  color: string;
  project_id: string;
  when: TriggerWhen;
  /** "after": the node whose finishing fires the trigger. */
  source_id: string | null;
  target_ids: string[];
  /** after/inbox: optional file filter; watch: files to watch (relative to the project folder). */
  pattern: string;
  cron: string;
  /** prompt.md; empty: the target's own prompt. */
  prompt: string;
  enabled: boolean;
  board_x: number | null;
  board_y: number | null;
  group_id: string | null;
  last_fired: { at: number; file: string | null; result: string } | null;
  next_run: number | null;
}

/** One run of a node: started at, by what, how long (seconds; null = not applicable / still running), how it ended (null = running). */
export interface HistoryEntry {
  at: number;
  source: string;
  duration: number | null;
  end: string | null;
}

export interface InboxItem {
  name: string;
  /** Item type (front matter `type:` or file name pattern); null: the inbox's default actions. */
  type?: string | null;
  /** Relative to the project folder. */
  path: string;
  mtime: number;
  size: number;
}

export interface InboxAction {
  name: string;
  folder: string;
}

/** A kind of inbox item with its own actions, e.g. change-request: Approve / Backlog. */
export interface InboxType {
  name: string;
  /** File name pattern, e.g. CR-*.md; an item's front matter `type:` wins. */
  pattern: string;
  actions: InboxAction[];
  /** Defined by a To inbox node (id and name); else a project-level type, being phased out. */
  node_id?: string;
  node?: string;
  legacy?: boolean;
}

export interface InboxConfig {
  folder: string;
  /** Actions for items without a type. */
  actions: InboxAction[];
  types?: InboxType[];
}

export interface NtfySettings {
  enabled: boolean;
  server: string;
  topic: string;
  token_set: boolean;
  priority: number;
  delay_s: number;
  notify_idle: boolean;
  public_url: string;
  login_check: boolean;
  login_remind_h: number;
  notify_inbox: boolean;
  notify_health: boolean;
}

/** A stored API key: the key itself never leaves the server. */
export interface ApiKey {
  id: string;
  name: string;
  hint: string;
  created_at: number;
  updated_at: number | null;
  default: boolean;
}

export interface Settings {
  agents: AgentSettings;
  ntfy: NtfySettings;
  login: { logged_in: boolean | null; checked_at: number | null; detail: string | null; error: string | null; reminded_at: number | null };
  last_send: { at: number | null; ok: boolean | null; error: string | null };
  openrouter_keys: ApiKey[];
}

export interface AgentSettings {
  assistant_provider: AssistantProvider;
  claude_enabled: boolean;
  github_enabled: boolean;
}

export type SettingsInput = Partial<Omit<NtfySettings, "token_set">> & { token?: string | null; agents?: Partial<AgentSettings> };

export interface FileEntry {
  name: string;
  /** Relative to the project folder. */
  path: string;
  dir: boolean;
  size: number | null;
  mtime: number | null;
  repository?: RepositoryInfo | null;
}

export interface RepositoryInfo {
  kind: "repository" | "submodule";
  /** Parent repository folder relative to the project; "" is the project folder. */
  parent: string;
  ignored: boolean;
  tracked: boolean;
  dismissed: boolean;
}

export interface GitChange {
  path: string;
  orig: string | null;
  status: "modified" | "added" | "deleted" | "renamed" | "untracked" | "conflict";
  staged: boolean;
  blocked?: string;
  index_removed?: boolean;
  untracking?: boolean;
}

export type GitStatus =
  | { repo: false }
  | {
      repo: true;
      branch: string;
      head: { hash: string; short: string; subject: string; author: string; time: number } | null;
      upstream: string | null;
      ahead: number | null;
      behind: number | null;
      changes: GitChange[];
    };

export interface FileContent {
  path: string;
  name: string;
  size: number;
  mtime: number;
  mime: string;
  text: string | null;
  binary: boolean;
  too_large?: boolean;
}

export interface BoardGroup {
  id: string;
  name: string;
  color: string;
  project_id: string;
  x: number;
  y: number;
  width: number;
  height: number;
  /** Shown as one small card; its members are hidden and links attach to the card. */
  collapsed?: boolean;
  /** Optional; shown at the top of the group (shortened on the collapsed card). */
  description?: string;
}

export type TriggerInput = Pick<Trigger, "name" | "when" | "source_id" | "target_ids" | "pattern" | "cron" | "prompt" | "enabled"> & {
  to_inbox?: ToInbox | null;
  project_id: string;
  board_x?: number;
  board_y?: number;
};

export interface UsageWindow {
  used_percentage: number;
  resets_at?: number;
}

export interface Usage {
  enabled: boolean;
  windows: Partial<Record<"five_hour" | "seven_day" | "spend_limit", UsageWindow>> & Record<string, UsageWindow>;
  updated_at: number | null;
  source_agent_id: string | null;
  session_cost_usd: number;
}

export type AgentInput = Pick<
  Agent,
  "name" | "color" | "home_dir" | "command" | "shutdown_command" | "open_url" | "autostart" | "prompt" | "run" | "project_id"
  | "mode" | "permission_mode" | "allowed_tools" | "keep_conversation" | "model" | "notify_input"
  | "output" | "system" | "greet" | "show_tab" | "output_folder" | "api_key" | "aspect_ratio" | "resolution" | "duration"
> & { create_home?: boolean; board_x?: number; board_y?: number };

export interface Project {
  id: string;
  name: string;
  color: string;
  folder: string;
  description: string | null;
  position: number;
  /** Pausing stops sessions and disables automatic work until resumed. */
  paused: boolean;
  /** Minutes; the health check warns (never stops) when a run takes longer. Default 10. */
  max_runtime?: number;
  /** Seconds allowed for shell shutdown commands. Default 10. */
  shutdown_timeout?: number;
  inbox: InboxConfig;
  inbox_count: number;
  /** Configuration problem (e.g. invalid YAML in .agentsproject, missing folder). */
  error: string | null;
}

export type ProjectInput = Pick<Project, "name" | "color" | "folder" | "description"> & { create_folder?: boolean };
export type ProjectUpdate = Partial<Pick<Project, "name" | "color" | "description" | "paused" | "inbox" | "max_runtime" | "shutdown_timeout">>;

export interface FsListing {
  path: string;
  parent: string | null;
  root: string;
  entries: { name: string; path: string }[];
}

export class ApiError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

async function request<T>(method: string, url: string, body?: unknown): Promise<T> {
  const res = await fetch(url, {
    method,
    credentials: "same-origin",
    headers: body !== undefined ? { "content-type": "application/json" } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) {
    let msg = res.statusText;
    try {
      const data = await res.json();
      if (typeof data.detail === "string") msg = data.detail;
      else if (Array.isArray(data.detail))
        msg = data.detail.map((d: { msg: string }) => d.msg.replace(/^Value error, /, "")).join("; ");
    } catch {
      /* ignore */
    }
    throw new ApiError(res.status, msg);
  }
  return res.status === 204 ? (undefined as T) : res.json();
}

export const api = {
  me: () => request<{ fs_root: string; shell: string; providers: { claude: boolean; github: boolean; openrouter: boolean }; assistant_provider: AssistantProvider; openrouter_keys: string[] }>("GET", "/api/me"),
  assistant: (project: string, after = 0) =>
    request<{ entries: TranscriptEntry[]; seq: number; runtime: Agent["runtime"]; provider: AssistantProvider }>("GET", `/api/projects/${project}/assistant?after=${after}`),
  assistantSend: (project: string, text: string) => request<{ ok: boolean }>("POST", `/api/projects/${project}/assistant`, { text }),
  assistantCancel: (project: string) => request<{ ok: boolean }>("POST", `/api/projects/${project}/assistant/cancel`),
  assistantReset: (project: string) => request<{ ok: boolean }>("POST", `/api/projects/${project}/assistant/reset`),
  previewTrigger: (data: { project_id: string; when: string; source_id: string | null; pattern: string; prompt: string }) =>
    request<{ prompt: string; file: string | null; needs_file: boolean }>("POST", "/api/triggers/preview", data),
  openRouterModels: (output: OpenRouterOutput) =>
    request<{ models: OpenRouterModel[] }>("GET", `/api/openrouter/models?output=${output}`),
  openRouterImagePrice: (model: string) =>
    request<{ price: string | null }>("GET", `/api/openrouter/image-price?model=${encodeURIComponent(model)}`),
  agents: () => request<Agent[]>("GET", "/api/agents"),
  create: (data: AgentInput) => request<Agent>("POST", "/api/agents", data),
  update: (id: string, data: Partial<Omit<AgentInput, "project_id">> & { collapsed?: boolean; board_x?: number; board_y?: number; group_id?: string | null }) =>
    request<Agent>("PATCH", `/api/agents/${id}`, data),
  remove: (id: string) => request<void>("DELETE", `/api/agents/${id}`),
  start: (id: string) => request<Agent>("POST", `/api/agents/${id}/start`),
  stop: (id: string) => request<Agent>("POST", `/api/agents/${id}/stop`),
  restart: (id: string) => request<Agent>("POST", `/api/agents/${id}/restart`),
  prompt: (id: string, text?: string) => request<{ ok: boolean }>("POST", `/api/agents/${id}/prompt`, { text }),
  listFiles: (project: string, path = "") =>
    request<{ path: string; entries: FileEntry[]; truncated: boolean }>("GET", `/api/projects/${project}/files?path=${encodeURIComponent(path)}`),
  readFile: (project: string, path: string) => request<FileContent>("GET", `/api/projects/${project}/file?path=${encodeURIComponent(path)}`),
  openReadme: (project: string) => request<FileContent>("POST", `/api/projects/${project}/readme`),
  writeFile: (project: string, path: string, text: string, mtime?: number | null) =>
    request<FileEntry>("PUT", `/api/projects/${project}/file`, { path, text, mtime: mtime ?? null }),
  createFile: (project: string, path: string, dir: boolean) => request<FileEntry>("POST", `/api/projects/${project}/files`, { path, dir }),
  moveFile: (project: string, src: string, dst: string) => request<FileEntry>("POST", `/api/projects/${project}/files/move`, { src, dst }),
  deleteFile: (project: string, path: string) => request<void>("DELETE", `/api/projects/${project}/files?path=${encodeURIComponent(path)}`),
  gitRepos: (project: string) => request<{ repos: string[]; truncated: boolean }>("GET", `/api/projects/${project}/git/repos`),
  gitInit: (project: string) => request<{ repos: string[]; truncated: boolean }>("POST", `/api/projects/${project}/git/init`),
  gitExclude: (project: string, repo: string, untrack = false) =>
    request<RepositoryInfo>("POST", `/api/projects/${project}/git/exclude`, { repo, untrack }),
  gitDismiss: (project: string, repo: string) =>
    request<RepositoryInfo>("POST", `/api/projects/${project}/git/dismiss`, { repo }),
  gitStatus: (project: string, repo: string) => request<GitStatus>("GET", `/api/projects/${project}/git/status?repo=${encodeURIComponent(repo)}`),
  gitDiff: (project: string, repo: string, path: string) =>
    request<{ path: string; diff: string; truncated: boolean }>(
      "GET",
      `/api/projects/${project}/git/diff?repo=${encodeURIComponent(repo)}&path=${encodeURIComponent(path)}`,
    ),
  gitCommit: (project: string, repo: string, message: string, paths: string[]) =>
    request<GitStatus>("POST", `/api/projects/${project}/git/commit`, { repo, message, paths }),
  gitRevert: (project: string, repo: string, paths: string[]) => request<GitStatus>("POST", `/api/projects/${project}/git/revert`, { repo, paths }),
  gitPush: (project: string, repo: string) =>
    request<{ output: string; status: GitStatus }>("POST", `/api/projects/${project}/git/push?repo=${encodeURIComponent(repo)}`),
  rawUrl: (project: string, path: string, download = false) =>
    `/api/projects/${project}/raw?path=${encodeURIComponent(path)}${download ? "&download=true" : ""}`,
  settings: () => request<Settings>("GET", "/api/settings"),
  saveSettings: (data: SettingsInput) => request<Settings>("PUT", "/api/settings", data),
  testNtfy: () => request<Settings>("POST", "/api/settings/test-ntfy"),
  checkLogin: () => request<Settings>("POST", "/api/settings/check-login"),
  addOpenRouterKey: (name: string, key: string) => request<Settings>("POST", "/api/settings/openrouter-keys", { name, key }),
  updateOpenRouterKey: (id: string, data: { name?: string; key?: string; default?: boolean }) =>
    request<Settings>("PATCH", `/api/settings/openrouter-keys/${id}`, data),
  removeOpenRouterKey: (id: string) => request<Settings>("DELETE", `/api/settings/openrouter-keys/${id}`),
  transcript: (id: string, after = 0) => request<Transcript>("GET", `/api/agents/${id}/transcript?after=${after}`),
  cancel: (id: string) => request<{ ok: boolean }>("POST", `/api/agents/${id}/cancel`),
  newConversation: (id: string) => request<{ ok: boolean }>("POST", `/api/agents/${id}/new-conversation`),
  reorder: (ids: string[]) => request<{ ok: boolean }>("POST", "/api/agents/reorder", { ids }),
  usage: () => request<Usage>("GET", "/api/usage"),
  triggers: () => request<Trigger[]>("GET", "/api/triggers"),
  createTrigger: (data: TriggerInput) => request<Trigger>("POST", "/api/triggers", data),
  updateTrigger: (id: string, data: Partial<Omit<TriggerInput, "project_id">> & { group_id?: string | null }) =>
    request<Trigger>("PATCH", `/api/triggers/${id}`, data),
  removeTrigger: (id: string) => request<void>("DELETE", `/api/triggers/${id}`),
  projectHistory: (project: string, limit = 300) =>
    request<{ entries: (HistoryEntry & { node_id: string })[] }>("GET", `/api/projects/${project}/history?limit=${limit}`),
  nodeHistory: (id: string, limit = 100) => request<{ entries: HistoryEntry[] }>("GET", `/api/nodes/${id}/history?limit=${limit}`),
  fireTrigger: (id: string) => request<Trigger>("POST", `/api/triggers/${id}/fire`),
  inbox: (project: string) => request<InboxConfig & { items: InboxItem[] }>("GET", `/api/projects/${project}/inbox`),
  inboxAction: (project: string, path: string, action: string) =>
    request<{ path: string; action: string }>("POST", `/api/projects/${project}/inbox/action`, { path, action }),
  groups: () => request<BoardGroup[]>("GET", "/api/groups"),
  createGroup: (data: Omit<BoardGroup, "id">) => request<BoardGroup>("POST", "/api/groups", data),
  updateGroup: (id: string, data: Partial<Omit<BoardGroup, "id" | "project_id">>) => request<BoardGroup>("PATCH", `/api/groups/${id}`, data),
  removeGroup: (id: string) => request<void>("DELETE", `/api/groups/${id}`),
  projects: () => request<Project[]>("GET", "/api/projects"),
  createProject: (data: ProjectInput & { kickstart?: { type: string; params: Record<string, string> } }) =>
    request<Project>("POST", "/api/projects", data),
  autoLayout: (projectId: string, sizes: Record<string, [number, number]> = {}) =>
    request<{ nodes: number; groups: number }>("POST", `/api/projects/${projectId}/layout`, { sizes }),
  kickstarts: () => request<{ kickstarts: Kickstart[] }>("GET", "/api/kickstarts"),
  updateProject: (id: string, data: ProjectUpdate) => request<Project>("PATCH", `/api/projects/${id}`, data),
  removeProject: (id: string) => request<void>("DELETE", `/api/projects/${id}`),
  fsList: (path?: string, base?: string) => {
    const q = new URLSearchParams();
    if (path) q.set("path", path);
    if (base) q.set("base", base);
    return request<FsListing>("GET", `/api/fs/list${q.size ? `?${q}` : ""}`);
  },
  mkdir: (path: string) => request<{ path: string }>("POST", "/api/fs/mkdir", { path }),
};
