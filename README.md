# Claude Teams Monitor

一个用于监控和管理 Claude Code Teams 会话的 Web 仪表盘。实时追踪团队成员通信、任务状态、会话历史，并提供崩溃恢复能力。

![Dashboard](docs/screenshots/dashboard.png)

![Sessions](docs/screenshots/sessions.png)

## 功能

- **团队监控面板** — 实时查看所有团队状态、成员列表、消息数量、健康状态
- **消息时间线** — 合并展示团队成员间的通信记录，支持结构化消息解析
- **会话管理** — 浏览、搜索、查看所有 Claude Code 会话的详细内容和工具调用
- **任务追踪** — 查看团队任务分配和完成状态
- **对话快照** — 自动轮询 JSONL 会话文件，提取对话并生成 Markdown 快照
- **上下文压缩** — 对话过长时自动压缩，保留摘要 + 最近消息
- **崩溃恢复** — 一键生成恢复 Prompt，支持单成员替换或全团队重启
- **会话恢复** — 提取会话上下文（目标、修改文件、关键决策、最近对话），生成恢复命令
- **实时推送** — SSE 事件流，文件变更自动通知前端刷新
- **团队管理** — 重命名、归档、批量操作、删除已停止的团队
- **跨平台** — 支持 Linux / macOS / Windows / WSL，自动检测 Claude 数据目录

## 快速开始

需要 Node.js 14+。

```bash
# 克隆项目
git clone <repo-url> && cd claude-teams-monitor

# 安装依赖
npm install

# 启动
npm start
```

打开 http://localhost:3456 即可使用。

也可以用启动脚本（自动检测环境、安装依赖、端口冲突处理）：

```bash
# Linux / macOS
./run.sh

# Windows
run.bat
```

## Docker 部署

```bash
# 构建并启动
docker-compose up -d

# 或手动构建
docker build -t claude-teams-monitor .
docker run -d -p 3456:3456 \
  -v ~/.claude:/data/.claude:ro \
  -e CLAUDE_DIR=/data/.claude \
  claude-teams-monitor
```

`docker-compose.yml` 默认将 `~/.claude` 以只读方式挂载到容器内。Windows 用户需修改卷映射路径。

## 后台运行

`start.sh` 提供了带自动重启的后台运行方式：

```bash
./start.sh &
# 日志输出到 /tmp/teams-monitor.log
```

进程异常退出时会自动在 3 秒后重启，正常退出（exit code 0）则不重启。

## 配置

通过环境变量配置：

| 变量 | 默认值 | 说明 |
|------|--------|------|
| `PORT` | `3456` | 服务端口 |
| `CLAUDE_DIR` | `~/.claude` | Claude Code 数据目录 |
| `ANTHROPIC_API_KEY` | — | AI 上下文压缩所需的 API Key |
| `OPENAI_BASE_URL` | — | API 基础 URL（兼容 OpenAI 格式） |
| `COMPRESS_MODEL` | — | 压缩使用的模型名称 |

## API

主要接口：

| 方法 | 路径 | 说明 |
|------|------|------|
| GET | `/api/teams` | 团队列表 |
| GET | `/api/teams/:id` | 团队详情 |
| GET | `/api/teams/:id/timeline` | 消息时间线 |
| GET | `/api/teams/:id/tasks` | 任务列表 |
| GET | `/api/teams/:id/health` | 健康检查 |
| POST | `/api/teams/:id/send` | 发送消息给成员 |
| POST | `/api/teams/:id/rename` | 重命名团队 |
| POST | `/api/teams/:id/restart` | 全团队重启恢复 |
| POST | `/api/teams/:id/recover/:member/execute` | 单成员恢复 |
| GET | `/api/sessions` | 会话列表 |
| GET | `/api/sessions/:id/summary` | 会话摘要 |
| GET | `/api/sessions/:id/messages` | 会话消息（分页） |
| GET | `/api/sessions/search?q=keyword` | 搜索会话 |
| POST | `/api/sessions/:id/recover` | 生成会话恢复命令 |
| GET | `/api/snapshots` | 对话快照列表 |
| GET | `/api/events` | SSE 实时事件流 |

## 项目结构

```
├── server.js                 # Express 服务，API 路由，SSE，文件监听
├── session-manager.js        # 会话扫描、解析、搜索、上下文提取、多层缓存
├── conversation-tracker.js   # 团队对话追踪、快照、压缩、恢复 Prompt 生成
├── public/
│   ├── index.html            # 团队监控主页
│   ├── sessions.html         # 会话管理页
│   └── app.js                # 前端逻辑
├── Dockerfile
├── docker-compose.yml
├── run.sh / run.bat          # 跨平台启动脚本
└── start.sh                  # 带自动重启的后台运行脚本
```

## 数据说明

本工具以只读方式访问 `~/.claude` 目录下的数据：

- `~/.claude/teams/` — 团队配置和 inbox 消息
- `~/.claude/tasks/` — 任务数据
- `~/.claude/projects/` — 会话 JSONL 文件
- `~/.claude/history.jsonl` — 会话历史索引

写入操作仅限于：
- `team-names.json` — 自定义团队名称
- `team-archives.json` — 归档状态
- `snapshots/` — 对话快照和恢复文档
- `session-archives/` — 会话存档 Markdown

## License

MIT
