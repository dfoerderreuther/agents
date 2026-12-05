# agents

A web console for running Claude Code sessions ("agents") on this machine, organised into
projects.

- **Projects** have a name, a color, a description and a **folder**, and can be paused.
- **Agents** belong to a project and work in its folder (an own or shared subfolder is optional).
  Each agent has a name, a color, a status and an optional cron schedule. It runs as **Claude**
  in a live terminal, **Claude headless** (`claude -p` per prompt, with a transcript), or as a
  plain **Shell** with an optional startup command (e.g. a dev server, whose output is the log).
- **Files**: a file browser per project, with a tree and an editor/viewer (markdown, code, images).
- **Board**: agents as boxes you can arrange and group; **triggers** let one agent prompt another
  when it finishes a turn.
- **Users**: a default admin account, user management, no public sign-up.
- **Notifications** via ntfy when an agent needs input, and a reminder when the Claude login is gone.

```
browser ──► Vite :8700 ──┬─ /api/auth/* ─► auth service :8711   (Node · Hono · better-auth · SQLite)
                         ├─ /api/*      ─► backend :8710        (FastAPI · SQLite · APScheduler)
                         └─ /ws/*       ─► backend :8710        (PTY ⇄ WebSocket ⇄ xterm.js)

agent session (claude) ── statusLine hook ─► backend /internal/statusline   (usage telemetry)
                       └─ UserPromptSubmit / Stop / Notification hooks ─► backend /internal/event
backend ── ntfy (optional) ─► your phone
```

## Run

Requires Node 22+, [uv](https://docs.astral.sh/uv/) and the `claude` CLI on your PATH.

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

## How it works

- **Projects.** The sidebar lists projects with agent counts and a pulse when one is working.
  `All agents` shows everything, tagged by project. A project's folder is locked while it has
  agents, and a project can only be deleted once it has none. Folders on disk are never deleted.
- **Pause / Activate.** The project header has a *Pause* button. While a project is paused,
  nothing in it starts on its own: schedules are removed (restored on *Activate*), triggers into or
  out of its agents are skipped (shown as "skipped: project paused"), and autostart is off. Running
  sessions keep running, and you can still prompt agents by hand.
- **Agent folders.** Inside a project, an agent works in the project folder by default. Choose
  *Subfolder* to give it `<project folder>/<subfolder>` instead: a new one (created if missing) or
  an existing one, which agents can share. The backend rejects anything outside the project folder.
  Agents without a project, for example ones created before projects existed, show up under
  *No project*. They can be moved into a project from their settings.
- **Sessions are persistent.** Each agent's process runs in a PTY owned by the backend.
  Collapsing a card or closing the tab only detaches the viewer. The scrollback is replayed when you
  reconnect. Several tabs can watch the same session.
- **Shell agents.** *Runs as → Shell* opens a login shell in the working folder. An optional
  startup command (`./start.sh`, `npm run dev`) runs first; its output is what you see, and when
  it ends you get the shell prompt. With *autostart*, a dev server comes up with the backend. No
  Claude wrapping, model or hooks.
- **Files.** The project header's *Files* button opens a file browser for the project folder:
  a tree ([react-arborist](https://github.com/brimdata/react-arborist); folders load when opened,
  double-click renames, drag to move, toolbar for new file/folder, delete, hidden files) and a
  viewer: markdown in [@uiw/react-md-editor](https://github.com/uiwjs/react-md-editor) (preview,
  split, edit; sanitized), other text in [CodeMirror 6](https://codemirror.net/) with syntax
  highlighting, images inline, binary or large files (over 2 MB) as download. Save with ⌘S; if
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
- **Schedules.** Standard 5-field cron, in the server's local time. When a schedule fires,
  the backend starts the session if needed, waits until it is idle (up to 10 min), then pastes the
  prompt and presses Enter. You see it happen in the terminal. The ✈ button sends the
  prompt immediately.
- **Trust prompt.** Claude asks whether to trust a new folder, and the default answer is *No, exit*.
  Scheduled prompts detect this screen and skip with a notice. Open the agent once and confirm.
- **Queueing.** Prompts for the same agent (schedule, ✈, triggers) are queued and delivered one after another.

## Board and triggers

The **Board** view (toggle Board / List in the page header) shows each agent as a small box you
can drag around. Positions are saved per agent. A clock icon marks agents with a schedule
(hover it to see the next run). Click a box to open the full agent (terminal and controls) in a
modal on top.

**Groups** are visual frames on the board: a dashed outline with a coloured label. Click
**Group** (top left of the board) to add one. Drag an agent into a frame to make it a member,
and drag it out to release it; the frame lights up while you drop. Dragging a frame by its label
moves its members with it. Select a frame to resize it from the corners and edges, and double-click
the label (or use the ⚙ icon) to rename it, change its colour or remove it. Removing a group keeps its
agents where they are. Groups have no effect on how agents run, and trigger lines are drawn
between agents whether or not they are grouped.

**Triggers** connect agents: drag from A's right handle to B's left handle and set:

- **When**: A finishes a turn and
  - **files matching a pattern changed** (a glob relative to A's folder, default `*.md`; `*` also
    matches subfolders). B gets one prompt per file. Placeholders: `{file}` (absolute path of the
    original file; nothing is copied), `{filename}`, `{folder}` (A's folder), `{source}` (A's name).
  - **always**: no file needed, e.g. "A finished a change, B runs the tests". B gets one prompt
    per turn. Placeholders: `{files}` (files changed during the turn, or "(none)"), `{folder}`,
    `{source}`.
- **Prompt** for B, using those placeholders.
- B is started with `--add-dir <A's folder>` (for `claude` agents, unless it already works in or
  below that folder), so it can read A's files without stopping at a permission prompt. A trigger
  added while B is running applies after B's session restarts.

A line on the board connects A and B, labelled with the pattern (or *on finish*) and the time it
last fired; click the line to edit or remove the trigger.

- For `claude` agents, turn start and end come from Claude Code **UserPromptSubmit** and **Stop
  hooks** injected through the same `--settings` file as the status line (`event_hook.py` →
  `POST /internal/event`, token-protected). For other commands, it is the session going from
  *idle* to *working* and back.
- "Changed during the turn" means modified since the turn started. Agents sharing a folder don't
  pick up each other's earlier work, but changes another agent makes in the same folder while the
  turn runs are included.
- The same file version never fires twice, and there are at most 5 prompts per turn.
- Loop guard: a turn started by a trigger counts one more hop than the turn that sent it;
  a cron, manual or typed prompt starts at zero. After 10 hops in a row triggers stop
  (shown on the trigger), which ends A ↔ B ping-pong without limiting frequent triggers.
- If the target agent isn't running, the trigger starts it, waits for Claude's input box
  and checks via the prompt hook that the prompt was accepted (pressing Enter once more if
  needed); otherwise the trigger shows "failed".
- Hidden folders, `node_modules`, `.venv` and build folders are not scanned.
- An agent cannot trigger itself. Deleting an agent removes its triggers.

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
- Triggers fire when a run ends, with no hooks needed. Transcripts are kept in
  `backend/.runtime/transcripts/` (last 1000 entries per agent).
- Headless runs don't report the 5h/7d usage figures (the status line only runs interactively).
  They are still counted in the account-wide figures the next terminal agent reports.

## Settings and notifications

Admins open **Settings** from the avatar menu.

- **Push notifications (ntfy)**: server (default `https://ntfy.sh`), topic, optional access token,
  the link base URL and priority. When an agent waits for you (a permission prompt, a question, or
  the folder-trust dialog), you get one message per wait: *Agent "name" requires your input.*
  Tapping it opens that agent (`/?agent=<id>`). The text is deliberately neutral: no prompts,
  output or tool names. Nothing is sent if you answer within *Notify after* (default 30 s). Optionally
  you can also be notified when an agent has finished and is idle.
  - Detection: Claude Code's **Notification hook** (same `--settings` file as the status line),
    plus the rendered terminal screen (`pyte`): every Claude decision dialog (permission prompt,
    question with options, plan approval, folder trust) ends with "Esc to cancel". Typing into the
    terminal clears it. Headless agents notify when a run fails or a tool was denied.
  - **Per agent** (*Notify when it needs input*): *Automatic* (default) notifies only for agents that
    run unattended, i.e. scheduled agents and targets of triggers; or *Always* / *Never*.
  - On public ntfy.sh, anyone who knows the topic can read it: use a long random topic or a token.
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
| `backend/agents.db` | projects, agents (folders, commands, prompts), triggers, groups, settings incl. the ntfy token |
| `backend/.runtime/` | generated hook settings (local paths) and headless transcripts (prompts and output) |
| `.run/` | `start.sh` pid file and the dev log |

Your Claude login is not stored here: the `claude` CLI keeps it (on macOS in the Keychain), and
agents use it as-is. The repository contains no accounts, paths or tokens; the only built-in
credential is the documented default `admin / admin`.

## Notes

- `npm run dev` runs uvicorn with `--reload`. Editing backend code restarts it and **ends all
  sessions**. Agents marked *autostart* come back up.
- Data: see [Private data](#private-data). Trigger history (last fired), waiting-for-input state
  and usage figures are kept in memory only. Older databases are migrated automatically.

## Layout

```
start.sh / stop.sh   run all services in the background
auth/      better-auth server (src/index.ts): username + admin plugins, default admin, no sign-up
backend/   FastAPI app (app/):
             main.py        API + websocket          sessions.py   terminal sessions (PTY, pyte screen)
             files.py       project file browser API
             headless.py    claude -p runs           scheduler.py  cron + prompt queue
             triggers.py    agent-to-agent triggers  notify.py     ntfy, login check
             telemetry.py   --settings for agents    auth.py       session check against auth service
             statusline_hook.py, event_hook.py       hook commands run inside agent sessions
web/       React + Ant Design UI (src/components): Dashboard, Board (React Flow), AgentCard,
           Terminal (xterm.js), Transcript, FileBrowser + FileViewer, AgentDialog, ProjectDialog,
           TriggerDialog, FolderPicker, UsageWidget, SettingsDialog, UsersDialog,
           ChangePasswordDialog, Login, ErrorBoundary
```
