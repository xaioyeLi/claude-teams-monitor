# Claude Teams Monitor

A web dashboard for monitoring and managing [Claude Code](https://docs.anthropic.com/en/docs/claude-code) Teams sessions. Track team communication, browse session history, recover from crashes — all from a single UI.

[中文说明](#中文说明)

![Dashboard](docs/screenshots/dashboard.png)

![Sessions](docs/screenshots/sessions.png)

## Features

- **Team Dashboard** — Real-time view of all teams: member status, message counts, health indicators
- **Message Timeline** — Merged chronological view of inter-member communication with structured message parsing
- **Session Browser** — Browse, search, and inspect all Claude Code sessions with full tool-call details
- **Task Tracking** — View task assignments and completion status across teams
- **Conversation Snapshots** — Auto-poll JSONL session files, extract conversations, generate Markdown snapshots
- **Context Compression** — Automatically compress long conversations, preserving summaries + recent messages (requires API key)
- **Crash Recovery** — One-click recovery prompt generation; supports single-member replacement or full-team restart
- **Session Recovery** — Extract session context (goals, modified files, key decisions, recent dialogue) and generate resume commands
- **Live Updates** — SSE event stream pushes file changes to the frontend in real time
- **Team Management** — Rename, archive, bulk operations, delete stopped teams
- **Cross-Platform** — Linux / macOS / Windows / WSL with automatic Claude data directory detection

## Quick Start

Requires Node.js 14+.

```bash
git clone https://github.com/xiaoyi-li/claude-teams-monitor.git
cd claude-teams-monitor
npm install
npm start
```

Open http://127.0.0.1:3456.

Or use the platform-specific launcher (auto-detects environment, installs deps, handles port conflicts):

```bash
# Linux / macOS
./run.sh

# Windows (auto-opens browser)
run.bat
```

## Docker

```bash
docker-compose up -d
```

Or build manually:

```bash
docker build -t claude-teams-monitor .
docker run -d -p 3456:3456 \
  -v ~/.claude:/data/.claude:ro \
  -e CLAUDE_DIR=/data/.claude \
  claude-teams-monitor
```

`docker-compose.yml` mounts `~/.claude` read-only by default. Windows users: edit the volume path in the compose file.

## Background Daemon

`start.sh` runs the server in the background with auto-restart:

```bash
./start.sh &
# Logs: /tmp/teams-monitor.log
```

Auto-restarts after 3s on abnormal exit; clean exit (code 0) stops the daemon.

## Configuration

Environment variables:

| Variable | Default | Description |
|----------|---------|-------------|
| `PORT` | `3456` | Server port |
| `CLAUDE_DIR` | `~/.claude` | Claude Code data directory |
| `ANTHROPIC_API_KEY` | — | API key for AI context compression |
| `OPENAI_BASE_URL` | — | Base URL for OpenAI-compatible API |
| `COMPRESS_MODEL` | — | Model name for compression |

## API Reference

### Teams

| Method | Endpoint | Description |
|--------|----------|-------------|
| GET | `/api/teams` | List all teams |
| GET | `/api/teams/:id` | Team details |
| GET | `/api/teams/:id/timeline` | Message timeline |
| GET | `/api/teams/:id/tasks` | Task list |
| GET | `/api/teams/:id/health` | Health check |
| POST | `/api/teams/:id/send` | Send message to member |
| POST | `/api/teams/:id/rename` | Rename team |
| POST | `/api/teams/:id/restart` | Full team restart recovery |
| POST | `/api/teams/:id/recover/:member/execute` | Single member recovery |

### Sessions

| Method | Endpoint | Description |
|--------|----------|-------------|
| GET | `/api/sessions` | List sessions (supports `?project=`, `?sort=`, `?offset=`, `?limit=`) |
| GET | `/api/sessions/projects` | List projects |
| GET | `/api/sessions/:id/summary` | Session summary |
| GET | `/api/sessions/:id/messages` | Session messages (paginated) |
| GET | `/api/sessions/search?q=keyword` | Full-text search across sessions |
| POST | `/api/sessions/:id/recover` | Generate session recovery command |

### Other

| Method | Endpoint | Description |
|--------|----------|-------------|
| GET | `/api/snapshots` | Conversation snapshot list |
| GET | `/api/events` | SSE real-time event stream |

## Project Structure

```
├── server.js                 # Express server, API routes, SSE, file watchers
├── session-manager.js        # Session scanning, parsing, search, context extraction, multi-layer cache
├── conversation-tracker.js   # Team conversation tracking, snapshots, compression, recovery prompts
├── public/
│   ├── index.html            # Team monitoring dashboard
│   ├── sessions.html         # Session browser
│   └── app.js                # Frontend logic (dashboard)
├── Dockerfile
├── docker-compose.yml
├── run.sh / run.bat          # Cross-platform launchers
└── start.sh                  # Background daemon with auto-restart
```

## How It Works

The tool reads Claude Code's local data directory (`~/.claude`) in read-only mode:

| Path | Content |
|------|---------|
| `~/.claude/teams/` | Team configs and inbox messages |
| `~/.claude/tasks/` | Task data |
| `~/.claude/projects/` | Session JSONL files |
| `~/.claude/history.jsonl` | Session history index |

Write operations are limited to the tool's own working directory:

- `team-names.json` — Custom team display names
- `team-archives.json` — Archive state
- `snapshots/` — Conversation snapshots and recovery docs
- `session-archives/` — Session archive Markdown exports

## Requirements

- Node.js 14+ (tested on 14, 16, 18, 20)
- Claude Code with Teams enabled (for team features)
- Any Claude Code installation (for session browser — works standalone)

## License

MIT

---

## 中文说明

一个用于监控和管理 Claude Code Teams 会话的 Web 仪表盘。实时追踪团队通信、浏览会话历史、崩溃一键恢复。

### 功能亮点

- **团队监控面板** — 实时查看所有团队状态、成员列表、消息数量、健康指标
- **消息时间线** — 按时间合并展示团队成员间的通信记录，支持结构化消息解析
- **会话浏览器** — 浏览、搜索、查看所有 Claude Code 会话的详细内容和工具调用
- **任务追踪** — 查看团队任务分配和完成状态
- **对话快照** — 自动轮询 JSONL 会话文件，提取对话并生成 Markdown 快照
- **上下文压缩** — 对话过长时自动压缩，保留摘要 + 最近消息（需要 API Key）
- **崩溃恢复** — 一键生成恢复 Prompt，支持单成员替换或全团队重启
- **会话恢复** — 提取会话上下文（目标、修改文件、关键决策、最近对话），生成恢复命令
- **实时推送** — SSE 事件流，文件变更自动通知前端刷新
- **团队管理** — 重命名、归档、批量操作、删除已停止的团队
- **跨平台** — 支持 Linux / macOS / Windows / WSL，自动检测 Claude 数据目录

### 快速开始

```bash
git clone https://github.com/xiaoyi-li/claude-teams-monitor.git
cd claude-teams-monitor
npm install
npm start
```

打开 http://127.0.0.1:3456 即可使用。

Windows 用户双击 `run.bat` 即可启动并自动打开浏览器。

### 数据安全

本工具以只读方式访问 `~/.claude` 目录，不会修改 Claude Code 的任何数据。写入操作仅限于工具自身的工作目录（团队名称、归档状态、快照等）。
