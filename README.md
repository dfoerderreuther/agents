# agents

A web console for running Claude Code, GitHub Copilot agents and shell jobs on this machine, organised into
projects and wired together with triggers.

- **Projects** are folders. Their configuration lives in the folder itself, in `.agentsproject/`
  (YAML and markdown), so it can be versioned with the project and edited by hand.
- **Nodes** belong to a project: **agents** (Claude in a live terminal, headless `claude -p`,
  or GitHub Copilot CLI per prompt), **shells** (a *service* such as a dev server, or a *job* that runs a command and
  finishes) and **triggers**.
- **Triggers** are nodes of their own: one source, n targets. They fire *after* a node finishes,
  on a cron *schedule*, when files in the project are *watched* and change, or when an item lands in
  the *inbox*.
- **Inbox**: agents or scripts write documents into the project's inbox folder; you review them
  and move them on with configurable actions (*Approve*, *Reject*, …).
- **Tabs per project**: *Readme*, *Inbox*, *Configuration* (board or list), *Files* (tree + editor) and
  *History* (one line per run of every node), *Settings* (name, color, description, inbox).
- **Users**: a default admin account, user management, no public sign-up.
- **Notifications** via ntfy when an agent needs input, an inbox item arrives, or the Claude login is gone.

```
browser ──► Vite :8700 ──┬─ /api/auth/* ─► auth service :8711   (Node · Hono · better-auth · SQLite)
                         ├─ /api/*      ─► backend :8710        (FastAPI · SQLite · APScheduler)
                         └─ /ws/*       ─► backend :8710        (PTY ⇄ WebSocket ⇄ xterm.js)

agent session (claude) ── statusLine hook ─► backend /internal/statusline   (usage telemetry)
                       └─ UserPromptSubmit / Stop / Notification hooks ─► backend /internal/event
backend ── ntfy (optional) ─► your phone
```

## Run

Requires Node 22+, [uv](https://docs.astral.sh/uv/) and the `claude` and/or `copilot` CLI on your PATH,
signed in for the providers you use.

```bash
npm install && npm run setup   # installs auth, web and backend dependencies
npm run dev                    # starts all three services
./start.sh / ./stop.sh         # same, in the background (logs in .run/dev.log)
```

Open **http://localhost:8700** (use `localhost`, not `127.0.0.1`: the websocket origin check
compares against `PUBLIC_URL`). To serve under a machine name instead, set `PUBLIC_HOST` in `.env`
(e.g. `PUBLIC_HOST=myhost`, then open `http://myhost:8700`). Sign in as **admin / admin**; you are asked to choose a new
password right away.

**HTTPS.** Set `HTTPS_CERT` and `HTTPS_KEY` in `.env` to a certificate for `PUBLIC_HOST`, for
example one made with [mkcert](https://github.com/FiloSottile/mkcert) (`mkcert myhost`). The app
is then served at `https://myhost:8700`. The browser has to trust the issuing CA. Auth, API and
websockets stay on plain loopback HTTP behind Vite's proxy. There is no public sign-up: admins add accounts under the avatar menu →
**Users** (username, display name, temporary password, role). Admins can also change roles, set a
temporary password, block and delete users. Users with a temporary password must change it at their
next sign-in. Everyone can change their own password from the avatar menu.

Roles:

| Role | Can |
| --- | --- |
| **Admin** | everything, including settings and users |
| **User** | projects, nodes, triggers, files, terminals; not settings or users |
| **Collaborator** | only project inboxes: see items, read and edit them, apply inbox actions (e.g. approve). No nodes, terminals, files outside the inbox, history or project settings. The backend enforces this on every request. |

The default admin is created whenever no admin exists. Accounts created before usernames existed
sign in with their email address.

Configuration lives in `.env` (see `.env.example`). `BETTER_AUTH_SECRET` is generated on first start.

| Variable | Default | Meaning |
|---|---|---|
| `PUBLIC_HOST` | `localhost` | Host name the browser uses; anything else makes Vite listen on all interfaces and allow that host |
| `HTTPS_CERT`, `HTTPS_KEY` | unset | Absolute paths to a certificate and key (e.g. mkcert) for `PUBLIC_HOST`; when both are set, the web server speaks https |
| `WEB_PORT` | `8700` | Web (Vite) port, the one you open |
| `AUTH_PORT` | `8711` | Auth service port |
| `PUBLIC_URL` | `http(s)://$PUBLIC_HOST:$WEB_PORT` | Origin the browser uses (trusted origin, websocket origin check); override behind a reverse proxy |
| `WEB_BIND` | `127.0.0.1` / `0.0.0.0` | Vite listen address (loopback for `localhost`, all interfaces otherwise) |
| `AGENTS_FS_ROOT` | `$HOME` | Project and agent folders must live inside this directory |
| `AGENTS_SCROLLBACK_BYTES` | `524288` | Output kept per session and replayed to new viewers |
| `AGENTS_TELEMETRY` | `true` | Inject the usage-reporting statusLine into `claude` agents |
| `AGENTS_API_PORT` | `8710` | Backend port (also used by the statusLine hook) |

## Project folder

```
my-project/
  README.md               project title and documentation
  .agentsproject/
    project.yaml          name, color, description, paused, inbox folder + actions
    board.yaml            board positions and groups (safe to delete)
    docs-writer/          one folder per node, named after it ("My Ägent" -> my-aegent)
      config.yaml         kind: agent | shell | trigger, and its settings
      prompt.md           the node's prompt (agents, triggers)
      runtime/            runtime data, not configuration (ignored via .agentsproject/.gitignore)
        history.log       one line per run
    nightly-schedule/
      config.yaml         kind: trigger, when: schedule, cron: "0 2 * * *", targets: [docs-writer]
  inbox/open/             default inbox folder
```

- The app keeps the project registry and global settings in its database. Conversation session ids
  live in `.agentsproject/.runtime/conversations/`. Configuration is re-read within a few seconds when
  they change on disk, whether you edit them by hand, pull them with git or an agent writes them.
- Nodes reference each other by folder name (`source:`, `targets:`). Renaming a node renames its
  folder and updates the triggers that point to it.
- *New project* on a folder that already has `.agentsproject` (e.g. a cloned repository) opens it
  with its nodes. *Remove* only unregisters the project; its folder and configuration stay.
- Databases from before this layout are migrated once: agents and their schedules and triggers
  are written into each project's `.agentsproject` (old cron settings become schedule triggers).
  Agents that had no project are not migrated.

## Files and Git: one agents repository, multiple software repositories

Each project can use a **1:n** layout: Git in the project folder versions agent configuration
and inbox content, while nested software folders have independent repositories.

```text
my-project/
  .git/                   agents repository, initialized explicitly
  .gitignore              runtime exclusions and approved software-folder exclusions
  .agentsproject/
  inbox/
  source/.git/            software repository
  services/api/.git/      another software repository
```

New projects receive a `README.md` headed with the project title and a root `.gitignore`;
existing content is preserved. The leftmost **Readme** tab opens the Markdown editor and
creates `README.md` if it is missing. Conversation state
and node runtime folders are excluded. **Initialize agents repository** in the Git tab creates
Git only after confirmation; it does not configure a remote.

Files shows validated nested Git roots in blue with a badge. Select one for **Open Git** or
**Exclude from parent Git**. On detection, a **Yes / No** modal offers exclusion. Yes appends
an anchored, literal folder rule to the nearest parent repository's `.gitignore` inside the
project (or the project folder when it has no Git root). No is remembered in
`.agentsproject/.runtime/repositories.json`; the warning badge and manual action remain.

The full-width **Files | GIT | Shell** tabs sit above the file/Git columns. **Shell** opens
an xterm terminal in the project root, with a separate persistent shell per signed-in user
and project. Switching tabs or reopening Files keeps the process running; **Reconnect**
reattaches to it, or starts a fresh shell after `exit`. Removing the project stops its shells.

Already tracked or staged software requires a second confirmation before removal from the
parent index. Files stay on disk. Commit the staged removals and `.gitignore` in the parent;
reverting those removals restores parent tracking without overwriting software files.
Parent Git commit/revert controls reject changes owned by an independent nested repository.
The Git picker provides separate status and commit controls for every discovered repository.

Worktrees with a `.git` file are supported. Intentional submodules keep their parent-managed
commit references and receive no exclusion prompt. Discovery scans up to 5000 folders, skipping
dependency/build folders and symlinks; Files can open a validated repository beyond that limit.

## How it works

- **Projects.** The sidebar lists projects with node counts, an inbox badge and a pulse when one
  is working. `All projects` shows one card per project (nodes, running and working, inbox items, health warnings, next scheduled run); a click opens the project, the inbox chip its inbox. A project's folder can't change
  after creation (its configuration lives there).
- **Pause / Resume.** *Pause* closes running agents, cancels queued prompts and stops shells,
  including the project shell. Schedules are removed and triggers into or out of the project are
  skipped. *Resume* restores schedules and triggers and starts terminal agents and shell nodes
  with **Start automatically** enabled. This setting also applies on server startup. You can
  still start nodes manually while paused. Conversation state is preserved.
- **Agent folders.** Inside a project, an agent works in the project folder by default. Choose
  *Subfolder* to give it `<project folder>/<subfolder>` instead: a new one (created if missing) or
  an existing one, which agents can share. The backend rejects anything outside the project folder.
- **Sessions are persistent.** Each agent's process runs in a PTY owned by the backend.
  Collapsing a card or closing the tab only detaches the viewer. The scrollback is replayed when you
  reconnect. Several tabs can watch the same session.
- **Shell nodes** run in a login shell in their working folder, with no Claude wrapping, model or hooks.
  - A **service** runs an optional startup command (`./start.sh`, `npm run dev`); its output is
    what you see, and when it ends you get the shell prompt. With *autostart*, a dev server comes
    up with the backend or when the project resumes. A service never finishes, so it doesn't fire *after* triggers.
  - A **job** runs its command once and finishes (status *done*, or *exited* with the exit code).
    Start it with ▶, from a schedule or from a trigger; *after* triggers fire when it ends, with
    `{exit_code}`. Trigger values arrive as environment variables: `AGENTS_PROMPT`, `AGENTS_FILE`,
    `AGENTS_FILES`, `AGENTS_SOURCE`, `AGENTS_EXIT_CODE`, …
  - Both types support **Start automatically** and an optional **Shutdown command**. The shutdown
    command runs in the node's working folder on project Pause, manual Stop/Restart and server
    shutdown. Project settings allow 10 seconds by default, configurable from 1 to 1440 seconds.
    Once the command finishes or times out, remaining managed processes are terminated, with
    forced cleanup when needed. Detached processes that have already left the managed process
    tree require an explicit shutdown command.
  - **Open URL after start** adds an HTTP(S) link to the shell node. Clicking Start or Restart opens
    the URL in a new browser tab after the start request succeeds. Automatic and MCP starts do not
    open tabs. This does not wait for the web server to be ready; a blocked popup leaves a clickable
    link in the console.
- **Prompt.** An agent's `prompt.md` is what the ✈ button sends, and what triggers send when they
  have no prompt of their own.
- **Files.** The project's *Files* tab is a file browser for the project folder:
  a tree ([react-arborist](https://github.com/brimdata/react-arborist); folders load when opened,
  double-click renames, drag to move, toolbar for new file/folder, delete, hidden files) and a
  viewer: markdown in a [CodeMirror 6](https://codemirror.net/) editor like Obsidian's: rendered
  headings, emphasis, links, lists, checkboxes, quotes, code and images, while the lines with the
  cursor show their markdown; ⌘-click opens a link. Tables stay as markdown text.
  Other text is in CodeMirror with syntax highlighting, images inline, binary or large files (over
  2 MB) as download. A copy button next to download copies the text, unsaved edits included. Save with ⌘S; if
  the file changed on disk meanwhile (an agent wrote it), you choose to overwrite or reload.
  All paths are confined to the project folder (`..` and symlinks pointing outside are refused;
  deleting a symlink removes only the link). HTML/SVG are never rendered from the app's origin.
- **Model.** Choose an alias (`opus`, `sonnet`, `haiku`, `fable`) or type a full model name; it is
  passed as `--model`, unless the command already sets one. Empty means claude's default. Running
  terminal agents pick up a change at their next start.
- **Command.** The agent runs `$SHELL -l -i -c "<command>; exec $SHELL -l -i"` in its working folder.
  Your rc files apply, and you drop back into a shell if Claude exits.
- **Status.** `stopped` (no process), `working` (recent output that wasn't keystroke echo
  or a resize redraw), `idle`, `exited`.
- **Delivery.** When a trigger or ✈ sends a prompt, the backend starts the session if needed,
  waits until it is idle (up to 10 min), then pastes the prompt and presses Enter. You see it
  happen in the terminal.
- **Trust prompt.** Claude asks whether to trust a new folder, and the default answer is *No, exit*.
  Scheduled prompts detect this screen and skip with a notice. Open the agent once and confirm.
- **History.** Every node keeps a one-line-per-run log in `.agentsproject/<node>/runtime/history.log`,
  shown in the project's *History* tab (all nodes, newest first, filterable by node) and in the
  node's own *History* tab: start time, what started it
  (`trigger <name>`, `schedule`, `manual`, `typed`, `autostart`), run time and end event
  (`finished`, `exit <code>`, `stopped`, `failed: …`). Attempts that started nothing (e.g.
  `already running`, `skipped: project paused`) are listed without a run time. Tab-separated,
  trimmed to the last 1000 lines.
- **Queueing.** Prompts for the same node (schedules, ✈, triggers) are queued and delivered one after another.

## Board and triggers

The *Configuration* tab shows the project as a **board** (or a list of cards). Agents and shells
are boxes, triggers are small nodes with lines from their source and to their targets. Drag nodes
around; positions are saved in `board.yaml`. Click an agent or shell to open it, with the tabs
*Main* (terminal or transcript, controls, its triggers), *History* and *Configuration* (its settings);
a trigger (click the node or one of its lines) opens with *Main* (overview, last firing, *Run now*),
*History* and *Configuration*. Schedules show up as trigger nodes (next run on the node).

**Groups** are visual frames: click **New group** (next to New node; it goes to a free spot), drag nodes in and out (the
frame lights up while you drop), move a frame by its label with its members, resize it when
selected, and double-click the label to rename, recolour or remove it. Removing a group keeps its
nodes where they are. Groups have no effect on how nodes run.

**Triggers** are created with *New node → Trigger*, or by dragging from one node's right handle to
another's left handle (that opens a prefilled *after* trigger). Dragging from a trigger to a node
adds a target; dragging from a node to an *after* trigger makes it the source. Dropping a drag from
a node's (or trigger's) right or bottom handle on empty board opens a small menu: *To inbox*, or a new
Claude / GitHub Copilot / OpenRouter agent or Shell node at that spot, connected to where the drag
began (from a node through a prefilled *after* trigger, from a trigger as one more target). Each trigger has:

- **When**
  - **after a node**: the source finishes a Claude turn, a headless run or a shell job.
    Optionally only when files matching a glob changed (relative to the source's folder, `*` also
    matches subfolders): then targets get one prompt per file.
  - **schedule**: standard 5-field cron, in the server's local time.
  - **watch files**: a glob relative to the project folder; fires for files that appear or change.
  - **inbox**: a new item in the project's inbox (optionally matching a glob).
- **Targets**: one or more nodes. Agents get the prompt; shell jobs run; services are started if
  they aren't running.
- **Prompt for the targets** (`prompt.md` of the trigger), optional: empty, each target runs its own
  `prompt.md`, which is where a node's work is described. Set, the trigger is a *prompt trigger*: it
  builds the prompt from what happened and the targets get that instead. Placeholders:
  `{file}` (absolute path; nothing is copied), `{filename}`, `{files}` (changed files, or
  "(none)"), `{folder}`, `{source}`, `{trigger}`, `{project}`, `{exit_code}`, and from the file's
  text `{last_line}` (last non-empty line) and `{content}`. The dialog previews the prompt with the
  newest matching file; the board shows it on the trigger (`→ {last_line}`).
- *Run now* fires it by hand, with the newest file matching its pattern; *Enabled* switches it off
  without deleting it.

Example: `last-name` writes `names.md` → trigger *after last-name*, pattern `names.md`, prompt
`{last_line}` → OpenRouter agent `portrait` (image) with the system prompt "Create a portrait photo
of this person". Every new name becomes a portrait in `portraits/`.

Details:

- Targets are started with `--add-dir <source folder>` (for `claude` agents, unless they already
  work in or below it), so they can read the source's files without a permission prompt. A trigger
  added while a target is running applies after its session restarts.
- For `claude` agents, turn start and end come from Claude Code **UserPromptSubmit** and **Stop
  hooks** injected through the same `--settings` file as the status line (`event_hook.py` →
  `POST /internal/event`, token-protected). For other commands, it is the session going from
  *idle* to *working* and back.
- "Changed during the turn" means modified since the turn started. The same file version never
  fires twice, and there are at most 5 prompts per firing.
- Loop guard: a run started by a trigger counts one more hop than the run that sent it; schedules,
  manual and typed prompts start at zero. After 10 hops in a row triggers stop (shown on the
  trigger), which ends A ↔ B ping-pong without limiting frequent triggers.
- If a target agent isn't running, the trigger starts it, waits for Claude's input box and checks
  via the prompt hook that the prompt was accepted (pressing Enter once more if needed); otherwise
  the trigger shows "failed".
- Hidden folders (including `.agentsproject`), `node_modules`, `.venv` and build folders are not scanned.
- Deleting a node removes it from every trigger.

## Inbox

Each project has an **inbox folder** (default `inbox/open`, relative to the project folder), set under
*Project → Settings → Inbox*. Item types and their actions come from [To inbox nodes](#to-inbox-nodes);
other items get *Approve* → `inbox/approved` and *Reject* → `inbox/rejected`.

- Anything that writes a file into the inbox folder, such as an agent told to "put your report into
  `inbox/open/`" or a shell job, creates an item. Subfolders are not listed.
- The *Inbox* tab lists the items (name and date, newest first) on the left, and shows the selected
  one on the right in the file viewer, where you can edit and save it. The action buttons move the
  item into the action's folder (a `-2` suffix avoids overwriting). The first action is the main one.
- A new item sends an ntfy message (*Project "name" has a new item for review.*) that opens the
  inbox (`/?inbox=<project id>`), and fires *inbox* triggers, e.g. to let an agent pre-check it.

## Headless agents

In an agent's settings, **Runs as → Headless** replaces the terminal with `claude -p` runs. Every
prompt (typed into the transcript, scheduled or from a trigger) runs once in the agent's folder,
and prompts queue one after another. The detail view shows a transcript of prompts, replies, tool
calls (click to expand) and results with duration and cost, plus a prompt box, a cancel button
and *New conversation*.

- **Login**: the same `claude` login as terminal agents, and the same subscription limits. A
  long-lived `CLAUDE_CODE_OAUTH_TOKEN` from `claude setup-token`, or `ANTHROPIC_API_KEY` for API
  billing, also work. If set, an API key takes precedence over the login.
- **Command** must start with `claude`; options such as `--model opus` are kept, and `-p`,
  `--output-format stream-json` and the session flags are added per run.
- **Permissions**: nobody can answer a permission prompt, so they are set up front:
  *Accept edits* (default), *Auto*, *Only listed tools*, *Plan only* or *Bypass all checks*, plus
  optional rules under *Also allow* (`--allowedTools`, e.g. `Bash(npm test)`). Denied tools are
  listed in the run's result line.
- **Keep the conversation** (default on) resumes the same Claude session (`--resume`), so the
  agent remembers earlier runs. Off: every prompt starts fresh.
- *After* triggers fire when a run ends, with no hooks needed. Transcripts are kept in
  `backend/.runtime/transcripts/` (last 1000 entries per agent).
- Headless runs don't report the 5h/7d usage figures (the status line only runs interactively).
  They are still counted in the account-wide figures the next terminal agent reports.

## GitHub Copilot agents

**New node → GitHub Copilot agent** creates a live terminal agent using the installed `copilot` CLI
and its local login (`copilot login` on the host). Claude and GitHub nodes can coexist in a project
and use the same prompts, schedules and triggers.

- **Runs as** selects **GitHub Copilot** (a persistent xterm terminal) or **GitHub Copilot headless**
  (one CLI run per prompt with a transcript). Existing GitHub nodes keep their headless mode.
  Switch modes in the node's configuration; switching stops the previous execution.
- Terminal agents have **Start**, **Stop**, **Restart**, automatic startup and an optional opening
  greeting, like Claude. You can type directly into the terminal and answer permissions or questions.
  Confirm folder trust in the terminal once before unattended prompts can be sent.
  Exiting Copilot ends its terminal session, so subsequent prompts cannot reach a leftover shell.
- **Command** starts with `copilot`; the app adds model, permissions and session flags.
  Headless runs also get a prompt and JSON output format.
  Leave **Model** empty to use Copilot's configured default, or enter a Copilot model ID.
- **Intro** (`system.md`) is added as instructions to every prompt. **Keep the conversation**
  resumes the same Copilot session between headless runs or terminal restarts.
  Headless **New conversation** makes the next run start fresh.
- **Permissions** use native Copilot rules, one per line under **Also allow**, e.g. `shell(npm test)`.
  *Accept edits* allows reads and file writes; *Assisted approval* uses Copilot's safety judge;
  *Only listed tools* allows reads and explicit rules; *Plan only* selects plan mode and denies
  shell/file-write tools; *Allow all* permits tools, paths and URLs, subject to organization policy.
- Terminal lifecycle hooks track typed and automated turns for history, input notifications and
  *After* triggers. They are loaded through an app-owned plugin in `backend/.runtime/`, without
  changing your Copilot settings or the project's hooks.
- Headless replies, tool calls, errors and duration appear in the transcript. Runs can be cancelled.
  GitHub runs do not report Claude subscription usage or a dollar cost.

Admins choose what the assistant runs on in **Settings → Assistant**: **Claude** (the default)
or **GitHub Copilot**. In **Settings → Agents**, the **Enable Claude agents** and **Enable GitHub Copilot agents** switches both
default to on. Disabling a provider blocks new nodes and new runs (manual, scheduled and triggered),
including its configuration assistant, without removing nodes or stopping work already running.
The selected assistant is unavailable if its provider is disabled.

## Assistant and MCP server

The **Configuration** tab has a chat panel on the right (collapsible): ask the selected assistant about the project
or have it set things up ("add a schedule that runs report every weekday at 8:00", "connect names to a
new OpenRouter image node"). Changes appear on the board while it works. Each message runs `claude -p`
or `copilot -p` in the project folder with only the agents MCP server and read-only file tools: it
can read the project and change the configuration through the API, but not edit files or run
commands. Conversations are separate per user, project and provider; switching back restores that
provider's chat. **+** starts a new one. Requires the selected CLI's local login.

The MCP server (`backend/app/mcp_server.py`, stdio) has tools to list and read projects, create,
change, delete and run nodes and triggers, auto layout the board, fire triggers, read history and transcripts, preview
trigger prompts and list OpenRouter models. It calls the backend's own API with the token in
`backend/.runtime/mcp-token` (created at start, mode 600, accepted only from 127.0.0.1) and acts as
a regular user (no settings, no users). To use it from your own Claude Code on the same machine:

```bash
claude mcp add agents -e PYTHONPATH=$PWD/backend -- $PWD/backend/.venv/bin/python -m app.mcp_server
```

Shell node tools expose `shutdown_command`, `autostart` and `open_url` for reading and configuration.
`stop_node` runs the configured shutdown command before terminating remaining managed processes.
`get_project` shows `shutdown_timeout`; `update_project` changes it in seconds.

### Collapsing groups

The **−** in a group's label collapses it into one card (name, number of nodes and triggers, how many are
working); **+** or a double click opens it again. Links to and from its members attach to the card.
Nothing around the group moves: an open group has a black background and lies on top of the collapsed
groups it overlaps. So rarely used groups can sit collapsed side by side and be opened one at a time.
Auto layout never opens, closes or moves a group, and keeps other nodes clear of it. Stored as
`collapsed: true` on the group in `board.yaml`.

A group can have a **description** (group settings, the gear in its label). It shows in the first lines
of the open group on a tint of the group's colour, and shortened to two lines on the collapsed card;
hover for the full text.

### Grid

The **#** icon (top left of the board, next to auto layout) shows a dot grid (20 px). While it is on, nodes and groups
snap to it when dragged, and a group's edges land on it when it is resized; new groups start on it.
Off: free placement, no dots. The setting (like the mini map's, the compass button) is kept per browser.

### Auto layout

**Auto layout** (the first icon top left of the board) arranges the nodes outside groups left to right along the
triggers: chains in straight rows, branches side by side, separate flows stacked, unconnected nodes in a
grid below. Groups are left exactly as they are (position, size, members); the layout is lined up with
them so flows lead into and out of a group, and no node is placed on one. The assistant calls
the same thing (MCP tool `auto_layout`) after it adds or connects nodes. Code: `backend/app/layout.py`.

### Project kick start

**New project → Start: GitHub repository**: enter a repository address (https or `git@github.com:`,
`…/tree/main` links work too) and where the project folder goes. The server clones it into a new folder
(no prompts; private repositories need git access on the server), creates the project and hands the
assistant a kick-start task: analyse the code (README, manifests, scripts, CI, tests), then create a first
set of nodes without running them: `install`, `build`, `test` (shell jobs), `run` (shell service), a
Claude agent `developer` whose prompt describes the project, and the loop: after developer → build →
test. The project opens with the assistant panel, so you can follow along and refine the setup.

Kick starts live in `backend/app/kickstart.py` (form fields, prepare step, assistant task); further ones
(e.g. website templates) are new entries there.

### Intro for Claude agents

A Claude agent (terminal or headless) can have an **intro** (`system.md`): who it is and how it works,
added to Claude's system prompt (`--append-system-prompt`) for every session and run. For example:

> You help create change requests. Ask the user for: title, affected system, reason, risk, rollback plan.
> When everything is complete, write the change request as Markdown to ./inbox/open/CR-<slug>.md.

With **"The agent starts the conversation"** (terminal agents) it opens the session itself: it introduces
itself and asks for what it needs. A running session picks up a changed intro when restarted. The
prompt (`prompt.md`) stays what the agent does when the Run button or a trigger starts it.

### Agents as project tabs

A Claude agent people talk to (e.g. a "Change Request Interviewer") can be an input point of its own:
**Behaviour → Show as a tab next to Inbox** gives it a project tab with its terminal (or transcript) and
the start / restart / configure buttons, so nobody has to find it on the board. A pulsing dot on the
tab shows that it is working. Collaborators don't see these tabs (they work in the inbox only).

### To inbox nodes

A **To inbox** node puts a node's documents into the inbox for review. Create it by dragging from the
node's right handle into empty board and choosing *To inbox*, or with *New node → To inbox*. It has:

- **Source node**: when it finishes, the files that run created, changed or moved and that match the
  **file pattern** (e.g. `out/*.md`; `*.md` matches at any depth) go to the inbox. **Each matching file
  becomes its own item**; the source keeps its file, the inbox gets a copy (`-2` suffix on a clash).
- **Item type**, e.g. `change-request`: shown on the item and used to filter. One To inbox node per type
  in a project.
- **Actions**: buttons on the item, each moving it to its folder, e.g. Approve → `inbox/approved`,
  Move to backlog → `backlog`. To make an action *do* something, add a watch trigger on its folder.

It is an end node: no follow-ups. For more work on the same output, drag another connection out of
the source node. Its history has a line per filed document. Which item came from which node is kept
in `.agentsproject/.runtime/inbox-items.json` (not in git).

Files written straight into the inbox folder still work: their type is `type:` in their markdown front
matter if a To inbox node has that type, else they get Approve and Reject. Item types set
in the project settings earlier (with a file name pattern) still apply but are no longer edited
there; remove them once a To inbox node covers them.

## OpenRouter agents

**New node → OpenRouter agent** (offered once an OpenRouter key exists under Settings → API keys,
or `OPENROUTER_API_KEY` is set; **Claude agent** is offered while claude is signed in). Each prompt
is one generation through the OpenRouter API:

- **System prompt** (`system.md`): sent with every run. **User prompt** (`prompt.md`, optional): used
  by *Run* and by triggers without a prompt of their own; a prompt trigger's text replaces it. Text
  models get them as system and user message; image and video models get one prompt, system first.
- **Output**: *text* (chat completion, saved as `.md`), *image* or *video* (a job at OpenRouter,
  checked every 10 s until the video is ready, then downloaded).
- **Model**: picked from OpenRouter's live model list for that output, with price; image and video
  models offer their own aspect ratios, resolutions and durations.
- **Output folder** (relative to the working folder, default `output`): every run writes a new file
  `<node>_<date>_<time>.<ext>`. An `after` trigger with a pattern like `*.png` passes it on.
- **Trigger files** go along with the prompt: text files are appended, images are sent as image input
  (reference image, or the first frame of a video) when the model takes images.
- **API key**: the default key or a named one (by name in `config.yaml`).

The transcript shows prompts, replies, the generated image or video and the cost per run.

```yaml
# .agentsproject/cover-image/config.yaml
kind: agent
mode: openrouter
model: qwen/qwen-image-2.1-turbo
output: image          # text | image | video
output_folder: output
aspect_ratio: "16:9"   # optional; also resolution, duration (video), api_key
```

## Health check

The backend checks node activity every 15 seconds. It only warns and never stops anything.

- **Long run:** a node's current run takes longer than the project's limit, which is 10 minutes by default. Set the limit in the project dialog under *Health check*, or as `max_runtime` (in minutes) in `project.yaml`. Shell services are not checked, because they are meant to keep running.
- **Incomplete file scan:** a watch or after trigger whose pattern has no folder (like `*.md`) scans the whole project. The scan stops after 20,000 files, so in a big project changes can be missed. Give the pattern a folder, like `inbox/approved/*.md`, and only that folder is scanned.
- **Follow-up not executed:** a trigger fired but its target didn't start. This covers a skipped trigger (loop guard, rate limit, no target), a target that refused the prompt, and a prompt still waiting in the target's queue after the limit. When a project is paused, triggers stopping is expected and is not flagged.

Each issue does three things, once:

- It marks the node or trigger on the board with an amber border and a ⚠ icon whose tooltip gives the reason. Claude agent cards show it too.
- It adds a `health check` line to the node's history.
- It sends an ntfy message, which you can turn off under Settings → Notifications → *Health check finds an issue*.

The mark clears when the run ends or when the trigger's next firing works.

## Settings and notifications

**Settings** is a page (avatar menu → *Settings*, or `#settings/<section>`), with its sections
listed on the left:

- *Your account*: **Profile** (display name) and **Password and sessions** (change password, sign
  out all other sessions).
- *Administration* (admins only): **Notifications**, **API keys**, **Agents**, **Claude login** and **Users**
  (add, set temporary password, change role, block, delete).

Each section saves on its own.

- **Push notifications (ntfy)**: server (default `https://ntfy.sh`), topic, optional access token,
  the link base URL and priority. When an agent waits for you (a permission prompt, a question, or
  the folder-trust dialog), you get one message per wait: *Agent "name" requires your input.*
  Tapping it opens that agent (`/?agent=<id>`). The text is deliberately neutral: no prompts,
  output or tool names. Nothing is sent if you answer within *Notify after* (default 30 s). Optionally
  you can also be notified when an agent has finished and is idle, and (on by default) when a new
  item arrives in a project inbox.
  - Detection: Claude Code's **Notification hook** (same `--settings` file as the status line),
    plus the rendered terminal screen (`pyte`): every Claude decision dialog (permission prompt,
    question with options, plan approval, folder trust) ends with "Esc to cancel". Typing into the
    terminal clears it. Headless agents notify when a run fails or a tool was denied.
  - **Per agent** (*Notify when it needs input*): *Automatic* (default) notifies only for agents that
    run unattended, i.e. targets of an enabled trigger (including schedules); or *Always* / *Never*.
  - On public ntfy.sh, anyone who knows the topic can read it: use a long random topic or a token.
- **OpenRouter API keys**: any number of named keys for the whole program, one of them the default
  (starred). They are write-only: the browser only ever sees a name and the last four characters.
  Add, rename, replace or delete them here.
- **Claude login**: `claude auth status` runs every 10 minutes. While the CLI is signed out, a
  reminder (*Sign-in required*) is sent every few hours (default 6 h). *Check now* shows the
  current state.

Settings are stored in the `settings` table of `backend/agents.db`; the token is never sent back
to the browser.

## Subscription usage

Anthropic has no public API for claude.ai **Pro/Max** usage. The Admin "Usage and Cost
Analytics" API only covers Console (API-key) and Enterprise organizations. Claude Code itself does
receive the 5-hour and 7-day utilization, and it hands that data to a
[statusLine command](https://code.claude.com/docs/en/statusline) as `rate_limits`.

So agents whose command starts with `claude` are launched with
`--settings backend/.runtime/statusline-settings.json`. Its status line (`backend/app/statusline_hook.py`)
reports model, context use, session cost and rate limits to the backend, and also prints a compact
status line in the terminal. The header shows the latest 5h/7d utilization; click it for reset times.
Each agent card shows its model, context bar and session cost.

- Data shows up after a session's first API response, and only on Pro/Max/Ultra plans.
- It is held in memory, so a backend restart clears it until a session reports again.
- The hook replaces your own status line inside agent sessions. Set `AGENTS_TELEMETRY=false` to turn it off.
- The hook posts to `127.0.0.1` with a random token generated per backend process. It isn't reachable through the web proxy.

## Security

- All services bind to `127.0.0.1`. Expose the console only through a TLS reverse proxy
  that routes the same three paths, and set `PUBLIC_URL` to that origin.
- Every API call and websocket checks the better-auth session against the auth service.
  Websockets also require the `Origin` to match `PUBLIC_URL`.
- The folder browser and agent folders are confined to `AGENTS_FS_ROOT`.
- Anyone who can sign in gets a shell as the user running the backend. Treat accounts like SSH keys.
- Change the default **admin / admin** password at first sign-in (the app insists). Only admins
  can manage users and settings; there is no public sign-up.
- ntfy messages only contain an agent's name and a link, never prompts or output. On a public ntfy
  server, use a long random topic or an access token.

## Private data

Everything personal stays local and is excluded by `.gitignore`:

| Path | Contains |
|---|---|
| `.env` | `BETTER_AUTH_SECRET` and your local configuration |
| `auth/auth.db` | user accounts, password hashes, sessions |
| `backend/agents.db` | the list of project folders and settings incl. the ntfy token and OpenRouter API keys (older databases also keep the pre-migration tables) |
| `<project>/.agentsproject/.runtime/conversations/` | Claude and Copilot session ids for nodes and the configuration assistant, ignored by git |
| `backend/.runtime/` | generated hook settings (local paths) and headless transcripts (prompts and output) |
| `.run/` | `start.sh` pid file and the dev log |

Node configuration and prompts are not in this repository: they live in each project's own
`.agentsproject/` folder, next to that project's files.

Conversation state is stored in one YAML file per node or assistant conversation under
`.agentsproject/.runtime/conversations/`. Existing database session ids are not migrated;
the first run after this change starts a new conversation.

Your Claude login is not stored here: the `claude` CLI keeps it (on macOS in the Keychain), and
agents use it as-is. The repository contains no accounts, paths or tokens; the only built-in
credential is the documented default `admin / admin`.

## Notes

- `npm run dev` runs uvicorn with `--reload`. Editing backend code restarts it and **ends all
  sessions**. Agents marked *autostart* come back up.
- Data: see [Private data](#private-data). Trigger history (last fired), waiting-for-input state
  and usage figures are kept in memory only.

## Layout

```
start.sh / stop.sh   run all services in the background
auth/      better-auth server (src/index.ts): username + admin plugins, default admin, no sign-up
backend/   FastAPI app (app/):
             main.py        API + websocket          sessions.py   terminal sessions (PTY, pyte screen)
             store.py       .agentsproject files     inbox.py      inbox API + monitor
             files.py       project file browser API
             apikeys.py     OpenRouter API keys      openrouter.py OpenRouter agents (models, runs)
             headless.py    claude -p runs           scheduler.py  cron + prompt queue
             assistant.py   chat panel (claude -p)   mcp_server.py MCP tools for the configuration
             kickstart.py   project kick starts (GitHub clone + setup task)
             layout.py      board auto layout (layered, groups kept)
             triggers.py    after / watch / inbox    notify.py     ntfy, login check
             telemetry.py   --settings for agents    auth.py       session check against auth service
             statusline_hook.py, event_hook.py       hook commands run inside agent sessions
web/       React + Ant Design UI (src/components): Dashboard, Board (React Flow), AgentCard,
           Terminal (xterm.js), Transcript, FileBrowser + FileViewer, InboxView, AgentDialog (+ OpenRouterFields), AssistantPanel,
           ProjectDialog, TriggerDialog, FolderPicker, UsageWidget, SettingsPage (+ ApiKeysCard, UsersSection),
           ChangePasswordDialog, Login, ErrorBoundary
```
