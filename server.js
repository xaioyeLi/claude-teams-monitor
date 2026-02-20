// Global error handlers — prevent silent crashes
process.on('uncaughtException', function(err) {
  console.error('[FATAL] Uncaught exception:', err.stack || err.message || err);
});
process.on('unhandledRejection', function(reason) {
  console.error('[FATAL] Unhandled rejection:', reason);
});

const express = require('express');
const path = require('path');
const fs = require('fs');
const os = require('os');

// Simple per-file write lock to prevent concurrent read-modify-write races
const fileLocks = new Map();
function withFileLock(filePath, fn) {
  if (!fileLocks.has(filePath)) fileLocks.set(filePath, Promise.resolve());
  const prev = fileLocks.get(filePath);
  const next = prev.then(fn, fn);
  fileLocks.set(filePath, next);
  return next;
}

const tracker = require('./conversation-tracker');
const SessionManager = require('./session-manager');

const app = express();
const PORT = process.env.PORT || 3456;

// Claude data directory - auto-detect platform
function detectClaudeDir() {
  const env = process.env.CLAUDE_DIR;
  if (env && fs.existsSync(env)) return env;

  // Standard locations
  const candidates = [
    path.join(os.homedir(), '.claude'),
    // Windows: %APPDATA%\claude
    process.env.APPDATA ? path.join(process.env.APPDATA, 'claude') : null,
    // WSL: /mnt/c/Users/<user>/.claude
    os.platform() === 'linux' ? path.join('/mnt/c/Users', os.userInfo().username, '.claude') : null,
  ].filter(Boolean);

  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return path.join(os.homedir(), '.claude');
}

const CLAUDE_DIR = detectClaudeDir();
const TEAMS_DIR = path.join(CLAUDE_DIR, 'teams');
const TASKS_DIR = path.join(CLAUDE_DIR, 'tasks');
const PROJECTS_DIR = path.join(CLAUDE_DIR, 'projects');

console.log(`Platform: ${os.platform()} (${os.arch()})`);
console.log(`Claude dir: ${CLAUDE_DIR}`);
console.log(`Teams dir: ${TEAMS_DIR} (exists: ${fs.existsSync(TEAMS_DIR)})`);

// Sanitize user-supplied path segments to prevent path traversal
function safeName(name) {
  if (!name || typeof name !== 'string') return null;
  // Reject anything with path separators or traversal patterns
  if (/[\/\\]/.test(name) || name === '.' || name === '..' || name.includes('..')) return null;
  return name;
}

// Custom team names storage
const NAMES_FILE = path.join(__dirname, 'team-names.json');
// Archived teams storage
const ARCHIVE_FILE = path.join(__dirname, 'team-archives.json');

function loadTeamNames() {
  try {
    if (fs.existsSync(NAMES_FILE)) return JSON.parse(fs.readFileSync(NAMES_FILE, 'utf-8'));
  } catch (e) { console.error('[loadTeamNames] Parse error:', e.message); }
  return {};
}

function saveTeamNames(names) {
  fs.writeFileSync(NAMES_FILE, JSON.stringify(names, null, 2));
}

function loadArchived() {
  try {
    if (fs.existsSync(ARCHIVE_FILE)) return JSON.parse(fs.readFileSync(ARCHIVE_FILE, 'utf-8'));
  } catch (e) { console.error('[loadArchived] Parse error:', e.message); }
  return {};
}

function saveArchived(data) {
  fs.writeFileSync(ARCHIVE_FILE, JSON.stringify(data, null, 2));
}

app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

// Path traversal protection middleware — validate all route params that become path segments
app.param('id', (req, res, next, val) => {
  if (!safeName(val)) return res.status(400).json({ error: 'Invalid team id' });
  next();
});
app.param('teamId', (req, res, next, val) => {
  if (!safeName(val)) return res.status(400).json({ error: 'Invalid team id' });
  next();
});
app.param('member', (req, res, next, val) => {
  if (!safeName(val)) return res.status(400).json({ error: 'Invalid member name' });
  next();
});
app.param('sessionId', (req, res, next, val) => {
  if (!safeName(val)) return res.status(400).json({ error: 'Invalid session id' });
  next();
});

// ========== SSE: Server-Sent Events ==========
const sseClients = new Set();

app.get('/api/events', (req, res) => {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    'Connection': 'keep-alive',
    'Access-Control-Allow-Origin': '*',
  });
  res.write('data: {"type":"connected"}\n\n');
  sseClients.add(res);
  req.on('close', () => sseClients.delete(res));
});

// SSE heartbeat: send a comment every 15s to keep connections alive
setInterval(() => {
  for (const client of sseClients) {
    try { client.write(':heartbeat\n\n'); } catch (e) { sseClients.delete(client); }
  }
}, 15000);

function broadcast(event) {
  const data = `data: ${JSON.stringify(event)}\n\n`;
  for (const client of sseClients) {
    try { client.write(data); } catch (e) { sseClients.delete(client); }
  }
}

// File watcher for real-time updates
const watchedDirs = new Set();
let watchDebounce = null;

function startWatching() {
  if (!fs.existsSync(TEAMS_DIR)) return;

  // Watch teams dir for new teams
  try {
    fs.watch(TEAMS_DIR, { recursive: false }, (eventType, filename) => {
      try { debounceNotify('teams_changed', { dir: filename || '' }); } catch (e) {}
    });
  } catch (e) { console.log('Watch teams dir failed:', e.message); }

  // Watch each team's inboxes
  try {
    for (const teamDir of fs.readdirSync(TEAMS_DIR)) {
      watchTeamInboxes(teamDir);
    }
  } catch (e) {}

  // Watch tasks dir
  if (fs.existsSync(TASKS_DIR)) {
    try {
      fs.watch(TASKS_DIR, { recursive: true }, (eventType, filename) => {
        try { debounceNotify('tasks_changed', { file: filename || '' }); } catch (e) {}
      });
    } catch (e) {}
  }
}

function watchTeamInboxes(teamId) {
  const inboxDir = path.join(TEAMS_DIR, teamId, 'inboxes');
  if (watchedDirs.has(inboxDir) || !fs.existsSync(inboxDir)) return;
  watchedDirs.add(inboxDir);
  try {
    fs.watch(inboxDir, (eventType, filename) => {
      try { debounceNotify('inbox_changed', { teamId, file: filename || '' }); } catch (e) {}
    });
  } catch (e) {}
}

function debounceNotify(type, data) {
  clearTimeout(watchDebounce);
  watchDebounce = setTimeout(() => {
    broadcast({ type, ...data, ts: Date.now() });
  }, 300);
}

// ========== API Routes ==========

// List all teams
app.get('/api/teams', (req, res) => {
  try {
    if (!fs.existsSync(TEAMS_DIR)) return res.json([]);
    const teamNames = loadTeamNames();
    const archived = loadArchived();
    const filterArchived = req.query.archived === 'true';
    const teams = fs.readdirSync(TEAMS_DIR).filter(d => {
      return fs.statSync(path.join(TEAMS_DIR, d)).isDirectory();
    }).map(dirName => {
      const configPath = path.join(TEAMS_DIR, dirName, 'config.json');
      let config = {};
      try { config = JSON.parse(fs.readFileSync(configPath, 'utf-8')); } catch (e) {}

      // Count messages
      let msgCount = 0;
      const inboxDir = path.join(TEAMS_DIR, dirName, 'inboxes');
      if (fs.existsSync(inboxDir)) {
        for (const f of fs.readdirSync(inboxDir)) {
          if (!f.endsWith('.json')) continue;
          try {
            const msgs = JSON.parse(fs.readFileSync(path.join(inboxDir, f), 'utf-8'));
            msgCount += msgs.length;
          } catch (e) {}
        }
      }

      // Watch this team's inboxes
      watchTeamInboxes(dirName);

      return {
        id: dirName,
        name: config.name || dirName,
        customName: teamNames[dirName] || null,
        description: config.description || '',
        createdAt: config.createdAt || null,
        leadSessionId: config.leadSessionId || null,
        memberCount: (config.members || []).length,
        msgCount,
        archived: !!archived[dirName],
        members: (config.members || []).map(m => ({
          name: m.name,
          agentType: m.agentType,
          color: m.color,
          model: m.model,
          joinedAt: m.joinedAt,
          backendType: m.backendType,
          sessionId: m.sessionId || null,
        }))
      };
    });
    // Filter by archive status
    const filtered = teams.filter(t => filterArchived ? t.archived : !t.archived);
    filtered.sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0));
    res.json(filtered);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Search teams (by name or content) — must be before :id routes
app.get('/api/teams/search', (req, res) => {
  try {
    const q = (req.query.q || '').toLowerCase().trim();
    const mode = req.query.mode || 'name';
    if (!q) return res.json([]);
    if (!fs.existsSync(TEAMS_DIR)) return res.json([]);
    const teamNames = loadTeamNames();
    const archived = loadArchived();
    const dirs = fs.readdirSync(TEAMS_DIR).filter(d => fs.statSync(path.join(TEAMS_DIR, d)).isDirectory());
    const results = [];
    for (const dirName of dirs) {
      const configPath = path.join(TEAMS_DIR, dirName, 'config.json');
      let config = {};
      try { config = JSON.parse(fs.readFileSync(configPath, 'utf-8')); } catch (e) {}
      const customName = teamNames[dirName] || '';
      const originalName = config.name || dirName;
      if (mode === 'name') {
        if (dirName.toLowerCase().includes(q) || originalName.toLowerCase().includes(q) || customName.toLowerCase().includes(q)) {
          results.push({ id: dirName, name: originalName, customName: customName || null, archived: !!archived[dirName], matchType: 'name' });
        }
      } else {
        const inboxDir = path.join(TEAMS_DIR, dirName, 'inboxes');
        let matched = false, matchSnippet = '';
        if (fs.existsSync(inboxDir)) {
          for (const f of fs.readdirSync(inboxDir)) {
            if (!f.endsWith('.json')) continue;
            try {
              const msgs = JSON.parse(fs.readFileSync(path.join(inboxDir, f), 'utf-8'));
              for (const msg of msgs) {
                const text = (msg.message || msg.text || '').toLowerCase();
                if (text.includes(q)) {
                  matched = true;
                  const idx = text.indexOf(q);
                  const start = Math.max(0, idx - 30);
                  const end = Math.min(text.length, idx + q.length + 30);
                  matchSnippet = (start > 0 ? '...' : '') + text.slice(start, end) + (end < text.length ? '...' : '');
                  break;
                }
              }
            } catch (e) {}
            if (matched) break;
          }
        }
        if (matched) {
          results.push({ id: dirName, name: originalName, customName: customName || null, archived: !!archived[dirName], matchType: 'content', snippet: matchSnippet });
        }
      }
    }
    res.json(results);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Batch archive — must be before :id routes
app.post('/api/teams/batch/archive', (req, res) => {
  try {
    const ids = req.body.ids || [];
    if (!ids.length) return res.status(400).json({ error: 'No team ids provided' });
    if (ids.some(id => !safeName(id))) return res.status(400).json({ error: 'Invalid team id in list' });
    const archived = loadArchived();
    const results = [];
    for (const id of ids) {
      const teamDir = path.join(TEAMS_DIR, id);
      if (fs.existsSync(teamDir)) {
        archived[id] = { archivedAt: new Date().toISOString() };
        results.push({ id, ok: true });
      } else {
        results.push({ id, ok: false, error: 'Not found' });
      }
    }
    saveArchived(archived);
    broadcast({ type: 'teams_changed' });
    res.json({ ok: true, results });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Batch unarchive
app.post('/api/teams/batch/unarchive', (req, res) => {
  try {
    const ids = req.body.ids || [];
    if (!ids.length) return res.status(400).json({ error: 'No team ids provided' });
    if (ids.some(id => !safeName(id))) return res.status(400).json({ error: 'Invalid team id in list' });
    const archived = loadArchived();
    for (const id of ids) delete archived[id];
    saveArchived(archived);
    broadcast({ type: 'teams_changed' });
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Rename a team (+ sync snapshot dir)
app.post('/api/teams/:id/rename', (req, res) => {
  try {
    const oldId = req.params.id;
    const teamDir = path.join(TEAMS_DIR, oldId);
    if (!fs.existsSync(teamDir)) return res.status(404).json({ error: 'Team not found' });
    const newName = req.body.name || '';
    const names = loadTeamNames();
    names[oldId] = newName;
    saveTeamNames(names);
    // Sync snapshot directory name (best-effort, skip invalid names)
    if (newName && newName !== oldId) {
      try { tracker.syncSnapshotDirName(oldId, newName); } catch (e) { /* ignore */ }
    }
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Get team detail
app.get('/api/teams/:id', (req, res) => {
  try {
    const configPath = path.join(TEAMS_DIR, req.params.id, 'config.json');
    if (!fs.existsSync(configPath)) return res.status(404).json({ error: 'Team not found' });
    const config = JSON.parse(fs.readFileSync(configPath, 'utf-8'));
    const teamNames = loadTeamNames();
    config.customName = teamNames[req.params.id] || null;
    res.json(config);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Get mailbox messages for a team member
app.get('/api/teams/:id/mailbox/:member', (req, res) => {
  try {
    const teamDir = path.join(TEAMS_DIR, req.params.id);
    if (!fs.existsSync(teamDir)) return res.status(404).json({ error: 'Team not found' });
    const mbPath = path.join(teamDir, 'inboxes', `${req.params.member}.json`);
    if (!fs.existsSync(mbPath)) return res.json([]);
    const messages = JSON.parse(fs.readFileSync(mbPath, 'utf-8'));
    res.json(messages);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Get all mailbox messages for a team (merged timeline)
app.get('/api/teams/:id/timeline', (req, res) => {
  try {
    const teamDir = path.join(TEAMS_DIR, req.params.id);
    if (!fs.existsSync(teamDir)) return res.status(404).json({ error: 'Team not found' });
    const inboxDir = path.join(teamDir, 'inboxes');
    if (!fs.existsSync(inboxDir)) return res.json([]);
    const allMessages = [];
    for (const file of fs.readdirSync(inboxDir)) {
      if (!file.endsWith('.json')) continue;
      const recipient = file.replace('.json', '');
      try {
        const msgs = JSON.parse(fs.readFileSync(path.join(inboxDir, file), 'utf-8'));
        for (const msg of msgs) {
          allMessages.push({
            ...msg,
            recipient,
            parsed: tryParseStructured(msg.text)
          });
        }
      } catch (e) {}
    }
    allMessages.sort((a, b) => new Date(a.timestamp) - new Date(b.timestamp));
    res.json(allMessages);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Get task list for a team
app.get('/api/teams/:id/tasks', (req, res) => {
  try {
    const teamDir = path.join(TEAMS_DIR, req.params.id);
    if (!fs.existsSync(teamDir)) return res.status(404).json({ error: 'Team not found' });
    const taskDir = path.join(TASKS_DIR, req.params.id);
    if (!fs.existsSync(taskDir)) return res.json([]);
    const tasks = [];
    for (const file of fs.readdirSync(taskDir)) {
      if (!file.endsWith('.json')) continue;
      try {
        const task = JSON.parse(fs.readFileSync(path.join(taskDir, file), 'utf-8'));
        tasks.push({ id: file.replace('.json', ''), ...task });
      } catch (e) {}
    }
    tasks.sort((a, b) => parseInt(a.id) - parseInt(b.id));
    res.json(tasks);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Send message to a team member (write to their inbox)
app.post('/api/teams/:id/send', (req, res) => {
  try {
    const { to, text, from } = req.body;
    if (!to || !text) return res.status(400).json({ error: 'Missing to/text' });

    // Validate team exists
    const teamDir = path.join(TEAMS_DIR, req.params.id);
    const configPath = path.join(teamDir, 'config.json');
    if (!fs.existsSync(configPath)) return res.status(404).json({ error: 'Team not found' });

    // Validate member exists
    const config = JSON.parse(fs.readFileSync(configPath, 'utf-8'));
    const members = (config.members || []).map(m => m.name);
    if (!members.includes(to)) {
      return res.status(400).json({ error: 'Member not found: ' + to, validMembers: members });
    }

    const inboxDir = path.join(teamDir, 'inboxes');
    if (!fs.existsSync(inboxDir)) fs.mkdirSync(inboxDir, { recursive: true });

    const inboxPath = path.join(inboxDir, `${to}.json`);

    // Use file lock to prevent concurrent read-modify-write races
    withFileLock(inboxPath, () => {
      let messages = [];
      try { messages = JSON.parse(fs.readFileSync(inboxPath, 'utf-8')); } catch (e) {}

      const msg = {
        from: from || 'human-operator',
        text,
        timestamp: new Date().toISOString(),
      };
      messages.push(msg);
      fs.writeFileSync(inboxPath, JSON.stringify(messages, null, 2));

      broadcast({ type: 'message_sent', teamId: req.params.id, to, from: msg.from });
      res.json({ ok: true, message: msg });
    }).catch(e => {
      res.status(500).json({ error: e.message });
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Get session transcript
app.get('/api/transcript/:sessionId', (req, res) => {
  try {
    const sid = req.params.sessionId;
    if (!fs.existsSync(PROJECTS_DIR)) return res.status(404).json({ error: 'No projects dir' });
    for (const projDir of fs.readdirSync(PROJECTS_DIR)) {
      const fullProjDir = path.join(PROJECTS_DIR, projDir);
      if (!fs.statSync(fullProjDir).isDirectory()) continue;
      const transcriptPath = path.join(fullProjDir, `${sid}.jsonl`);
      if (fs.existsSync(transcriptPath)) {
        const lines = fs.readFileSync(transcriptPath, 'utf-8').trim().replace(/\r\n/g, '\n').split('\n');
        const messages = [];
        for (const line of lines) {
          try {
            const obj = JSON.parse(line.trim());
            if (obj.type === 'user' || obj.type === 'assistant') {
              messages.push(simplifyMessage(obj));
            }
          } catch (e) {}
        }
        return res.json({ sessionId: sid, project: projDir, messages });
      }
    }
    res.status(404).json({ error: 'Transcript not found' });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Team health check - detect if team is actively running
app.get('/api/teams/:id/health', (req, res) => {
  try {
    const teamDir = path.join(TEAMS_DIR, req.params.id);
    if (!fs.existsSync(teamDir)) return res.json({ alive: false, reason: 'Team not found' });

    const inboxDir = path.join(teamDir, 'inboxes');
    if (!fs.existsSync(inboxDir)) return res.json({ alive: false, reason: 'No inboxes' });

    // Check the most recent modification time across all inbox files
    let latestMtime = 0;
    let latestFile = '';
    for (const f of fs.readdirSync(inboxDir)) {
      if (!f.endsWith('.json')) continue;
      const stat = fs.statSync(path.join(inboxDir, f));
      if (stat.mtimeMs > latestMtime) {
        latestMtime = stat.mtimeMs;
        latestFile = f;
      }
    }

    // Also check config.json mtime
    const configPath = path.join(teamDir, 'config.json');
    if (fs.existsSync(configPath)) {
      const cstat = fs.statSync(configPath);
      if (cstat.mtimeMs > latestMtime) latestMtime = cstat.mtimeMs;
    }

    const now = Date.now();
    const idleMs = now - latestMtime;
    const idleMinutes = Math.floor(idleMs / 60000);

    // Consider alive if activity within last 5 minutes
    const alive = idleMinutes < 5;

    res.json({
      alive,
      idleMinutes,
      lastActivity: new Date(latestMtime).toISOString(),
      lastFile: latestFile,
      status: alive ? 'running' : idleMinutes < 30 ? 'idle' : 'stopped',
    });
  } catch (e) {
    res.status(500).json({ alive: false, reason: e.message });
  }
});

// Archive a team
app.post('/api/teams/:id/archive', (req, res) => {
  try {
    const teamId = req.params.id;
    const teamDir = path.join(TEAMS_DIR, teamId);
    if (!fs.existsSync(teamDir)) return res.status(404).json({ error: 'Team not found' });
    const archived = loadArchived();
    archived[teamId] = { archivedAt: new Date().toISOString() };
    saveArchived(archived);
    broadcast({ type: 'teams_changed' });
    res.json({ ok: true, archived: teamId });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Unarchive a team
app.post('/api/teams/:id/unarchive', (req, res) => {
  try {
    const teamId = req.params.id;
    const teamDir = path.join(TEAMS_DIR, teamId);
    if (!fs.existsSync(teamDir)) return res.status(404).json({ error: 'Team not found' });
    const archived = loadArchived();
    delete archived[teamId];
    saveArchived(archived);
    broadcast({ type: 'teams_changed' });
    res.json({ ok: true, unarchived: teamId });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Recursive directory removal (Node 10 compatible)
function rmDirRecursive(dirPath) {
  if (!fs.existsSync(dirPath)) return;
  for (const entry of fs.readdirSync(dirPath)) {
    const full = path.join(dirPath, entry);
    if (fs.statSync(full).isDirectory()) {
      rmDirRecursive(full);
    } else {
      fs.unlinkSync(full);
    }
  }
  fs.rmdirSync(dirPath);
}

// Delete a stopped team
app.delete('/api/teams/:id', (req, res) => {
  try {
    const teamId = req.params.id;
    const teamDir = path.join(TEAMS_DIR, teamId);
    if (!fs.existsSync(teamDir)) {
      return res.status(404).json({ error: 'Team not found' });
    }

    // Check health - only allow deleting stopped teams
    const inboxDir = path.join(teamDir, 'inboxes');
    let latestMtime = 0;
    if (fs.existsSync(inboxDir)) {
      for (const f of fs.readdirSync(inboxDir)) {
        if (!f.endsWith('.json')) continue;
        const stat = fs.statSync(path.join(inboxDir, f));
        if (stat.mtimeMs > latestMtime) latestMtime = stat.mtimeMs;
      }
    }
    const configPath = path.join(teamDir, 'config.json');
    if (fs.existsSync(configPath)) {
      const cstat = fs.statSync(configPath);
      if (cstat.mtimeMs > latestMtime) latestMtime = cstat.mtimeMs;
    }

    const idleMinutes = Math.floor((Date.now() - latestMtime) / 60000);
    if (idleMinutes < 30) {
      return res.status(400).json({
        error: 'Team is still active or idle (not stopped). Only stopped teams (idle > 30min) can be deleted.',
        idleMinutes,
        status: idleMinutes < 5 ? 'running' : 'idle',
      });
    }

    // Delete team data directory
    rmDirRecursive(teamDir);

    // Delete snapshot directory if exists
    const snapshotDir = path.join(tracker.SNAPSHOTS_DIR, teamId);
    if (fs.existsSync(snapshotDir)) {
      rmDirRecursive(snapshotDir);
    }

    // Also check for renamed snapshot dirs (customName)
    const names = loadTeamNames();
    const customName = names[teamId];
    if (customName) {
      const renamedSnapshotDir = path.join(tracker.SNAPSHOTS_DIR, customName);
      if (fs.existsSync(renamedSnapshotDir)) {
        rmDirRecursive(renamedSnapshotDir);
      }
      delete names[teamId];
      saveTeamNames(names);
    }

    broadcast({ type: 'team_deleted', teamId });
    res.json({ ok: true, deleted: teamId });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// System info (for Docker/platform detection)
app.get('/api/system', (req, res) => {
  res.json({
    platform: os.platform(),
    arch: os.arch(),
    hostname: os.hostname(),
    claudeDir: CLAUDE_DIR,
    teamsDir: TEAMS_DIR,
    teamsExist: fs.existsSync(TEAMS_DIR),
    tasksExist: fs.existsSync(TASKS_DIR),
    nodeVersion: process.version,
    uptime: process.uptime(),
  });
});

function tryParseStructured(text) {
  try {
    const obj = JSON.parse(text);
    if (obj && obj.type) return { type: obj.type, ...obj };
  } catch (e) {}
  return null;
}

function simplifyMessage(obj) {
  const msg = { type: obj.type, uuid: obj.uuid };
  if (obj.message && obj.message.content) {
    if (typeof obj.message.content === 'string') {
      msg.text = obj.message.content;
    } else if (Array.isArray(obj.message.content)) {
      const texts = [];
      const toolUses = [];
      const toolResults = [];
      for (const block of obj.message.content) {
        if (block.type === 'text' && block.text) texts.push(block.text);
        else if (block.type === 'tool_use') toolUses.push({ name: block.name, id: block.id });
        else if (block.type === 'tool_result') toolResults.push({ tool_use_id: block.tool_use_id });
      }
      if (texts.length) msg.text = texts.join('\n');
      if (toolUses.length) msg.toolUses = toolUses;
      if (toolResults.length) msg.toolResults = toolResults;
    }
  }
  if (obj.message && obj.message.usage) {
    msg.tokens = (obj.message.usage.input_tokens || 0) + (obj.message.usage.output_tokens || 0);
  }
  return msg;
}

// ========== Conversation Tracker API ==========

// List all tracked team snapshots
app.get('/api/snapshots', (req, res) => {
  try {
    if (!fs.existsSync(tracker.SNAPSHOTS_DIR)) return res.json([]);
    const dirs = fs.readdirSync(tracker.SNAPSHOTS_DIR).filter(d => {
      return fs.statSync(path.join(tracker.SNAPSHOTS_DIR, d)).isDirectory();
    });
    const snapshots = dirs.map(d => {
      const meta = tracker.loadMeta(d);
      const members = Object.keys(meta.members || {});
      return {
        teamId: d,
        members,
        lastUpdate: meta.lastUpdate,
        compressionCount: meta.compressionCount || 0,
        memberStats: Object.fromEntries(
          Object.entries(meta.members || {}).map(([k, v]) => [k, { msgCount: v.msgCount }])
        ),
      };
    });
    res.json(snapshots);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Get a member's conversation markdown
// Supports: /api/snapshots/:teamId/lead, /api/snapshots/:teamId/inbox_team-lead,
//           /api/snapshots/:teamId/story-architect (auto-resolves to inbox_story-architect)
app.get('/api/snapshots/:teamId/:member', (req, res) => {
  try {
    const snapshotDir = path.join(tracker.SNAPSHOTS_DIR, req.params.teamId);
    let mdPath = path.join(snapshotDir, `${req.params.member}.md`);
    
    // If direct name not found, try inbox_ prefix
    if (!fs.existsSync(mdPath)) {
      mdPath = path.join(snapshotDir, `inbox_${req.params.member}.md`);
    }
    
    if (!fs.existsSync(mdPath)) return res.status(404).json({ error: 'No conversation found' });
    const content = fs.readFileSync(mdPath, 'utf-8');
    res.type('text/markdown').send(content);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Get a member's compressed summary
app.get('/api/snapshots/:teamId/:member/summary', (req, res) => {
  try {
    const summaryPath = path.join(tracker.SNAPSHOTS_DIR, req.params.teamId, `_summary_${req.params.member}.md`);
    if (!fs.existsSync(summaryPath)) return res.status(404).json({ error: 'No summary yet' });
    const content = fs.readFileSync(summaryPath, 'utf-8');
    res.type('text/markdown').send(content);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Get recovery prompt for a team
app.get('/api/snapshots/:teamId/recovery', (req, res) => {
  try {
    const recoveryPath = path.join(tracker.SNAPSHOTS_DIR, req.params.teamId, '_recovery.md');
    if (!fs.existsSync(recoveryPath)) {
      // Generate on demand
      const generated = tracker.generateRecoveryPrompt(req.params.teamId);
      if (!generated) return res.status(404).json({ error: 'Team not found or no data' });
    }
    const content = fs.readFileSync(recoveryPath, 'utf-8');
    res.type('text/markdown').send(content);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Force a full scan now
app.post('/api/snapshots/scan', (req, res) => {
  try {
    const count = tracker.fullScan();
    res.json({ ok: true, newMessages: count });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Force compress a member's conversation
app.post('/api/snapshots/:teamId/:member/compress', (req, res) => {
  try {
    tracker.compressConversation(req.params.teamId, req.params.member);
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ========== Recovery & Restart API ==========

// Get recovery context for a single member
app.get('/api/teams/:id/recovery/:member', (req, res) => {
  try {
    const context = tracker.generateMemberRecoveryContext(req.params.id, req.params.member);
    if (!context) return res.status(404).json({ error: 'Member or team not found' });
    res.json({ member: req.params.member, recoveryPrompt: context });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Replace a crashed member: kick old, prepare new with context
app.post('/api/teams/:id/replace-member', (req, res) => {
  try {
    const { memberName, newName, model } = req.body;
    if (!memberName) return res.status(400).json({ error: 'Missing memberName' });

    const result = tracker.prepareMemberReplacement(req.params.id, memberName, {
      newName: newName || undefined,
      model: model || undefined,
    });

    if (result.error) return res.status(400).json({ error: result.error });

    broadcast({ type: 'member_replaced', teamId: req.params.id, oldMember: memberName, newMember: result.newMember.name });
    res.json(result);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Prepare full team restart: generate all recovery contexts
app.post('/api/teams/:id/prepare-restart', (req, res) => {
  try {
    const result = tracker.prepareTeamRestart(req.params.id);
    if (result.error) return res.status(400).json({ error: result.error });

    broadcast({ type: 'team_restart_prepared', teamId: req.params.id });
    res.json(result);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Execute full team restart: write recovery prompts to inboxes so lead can pick them up
app.post('/api/teams/:id/restart', async (req, res) => {
  try {
    const result = tracker.prepareTeamRestart(req.params.id);
    if (result.error) return res.status(400).json({ error: result.error });

    const teamDir = path.join(tracker.TEAMS_DIR, req.params.id);
    const configPath = path.join(teamDir, 'config.json');
    const config = JSON.parse(fs.readFileSync(configPath, 'utf-8'));

    // Write recovery context to each member's inbox as a system message
    const inboxDir = path.join(teamDir, 'inboxes');
    if (!fs.existsSync(inboxDir)) fs.mkdirSync(inboxDir, { recursive: true });

    const restartTimestamp = new Date().toISOString();
    
    const lockPromises = [];
    for (const member of result.members) {
      if (!member.recoveryPrompt) continue;

      const inboxPath = path.join(inboxDir, `${member.name}.json`);
      
      lockPromises.push(withFileLock(inboxPath, () => {
        let messages = [];
        try { messages = JSON.parse(fs.readFileSync(inboxPath, 'utf-8')); } catch (e) {}

        messages.push({
          from: 'system-recovery',
          text: JSON.stringify({
            type: 'restart_recovery',
            recoveryPrompt: member.recoveryPrompt,
            timestamp: restartTimestamp,
            reason: req.body.reason || 'Manual restart via monitor',
          }),
          timestamp: restartTimestamp,
        });

        fs.writeFileSync(inboxPath, JSON.stringify(messages, null, 2));
      }));
    }
    await Promise.all(lockPromises);

    // Also write a restart marker to config
    config.lastRestart = {
      timestamp: restartTimestamp,
      reason: req.body.reason || 'Manual restart via monitor',
      memberCount: result.members.length,
    };
    fs.writeFileSync(configPath, JSON.stringify(config, null, 2));

    // Generate the recovery.md file too
    tracker.generateRecoveryPrompt(req.params.id);

    broadcast({ type: 'team_restarted', teamId: req.params.id, memberCount: result.members.length });
    res.json({
      ok: true,
      teamId: req.params.id,
      restartedAt: restartTimestamp,
      members: result.members.map(m => ({
        name: m.name,
        agentType: m.agentType,
        isLead: m.isLead,
        hasRecoveryPrompt: !!m.recoveryPrompt,
        recoveryPromptLength: m.recoveryPrompt ? m.recoveryPrompt.length : 0,
      })),
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ========== Member Recovery API (new flow) ==========

// Analyze context size for a member (check if compression needed)
app.get('/api/teams/:id/recover/:member/analyze', (req, res) => {
  try {
    // Make sure snapshots are fresh
    tracker.fullScan();
    const result = tracker.analyzeContextSize(req.params.id, req.params.member);
    if (result.error) return res.status(404).json({ error: result.error });
    res.json(result);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Get full structured context (for preview)
app.get('/api/teams/:id/recover/:member/context', (req, res) => {
  try {
    tracker.fullScan();
    const ctx = tracker.extractStructuredContext(req.params.id, req.params.member);
    if (!ctx) return res.status(404).json({ error: 'Member or team not found' });
    res.json({
      memberName: ctx.memberName,
      agentType: ctx.agentType,
      charCount: ctx.charCount,
      lineCount: ctx.lineCount,
      rawText: ctx.rawText,
      sectionCount: ctx.sections.length,
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// AI compress context
app.post('/api/teams/:id/recover/:member/compress', function(req, res) {
  try {
    tracker.fullScan();
    var ctx = tracker.extractStructuredContext(req.params.id, req.params.member);
    if (!ctx) return res.status(404).json({ error: 'Member or team not found' });

    // Save raw context file (always preserve original)
    tracker.saveRawContextFile(req.params.id, req.params.member);

    // Detect API config from environment
    var apiKey = process.env.ANTHROPIC_API_KEY || process.env.OPENAI_API_KEY || process.env.API_KEY || '';
    var baseUrl = process.env.ANTHROPIC_BASE_URL || process.env.OPENAI_BASE_URL || process.env.OPENAI_API_BASE || process.env.API_BASE_URL || '';
    var model = process.env.COMPRESS_MODEL || process.env.DEFAULT_MODEL || '';

    if (!apiKey) {
      return res.status(400).json({ error: 'No API key configured', hint: 'Set ANTHROPIC_API_KEY, OPENAI_API_KEY, or API_KEY environment variable' });
    }
    if (!baseUrl) {
      return res.status(400).json({ error: 'No API base URL configured', hint: 'Set ANTHROPIC_BASE_URL, OPENAI_BASE_URL, or API_BASE_URL environment variable' });
    }
    if (!model) {
      return res.status(400).json({ error: 'No model configured', hint: 'Set COMPRESS_MODEL or DEFAULT_MODEL environment variable' });
    }

    // Build compression prompt
    var compressPrompt = '你是一个上下文压缩助手。请将以下团队成员的工作上下文压缩为精炼的恢复摘要。\n\n' +
      '要求：\n1. 保留当前任务和状态（最重要）\n2. 保留已完成的关键工作成果\n3. 保留待办事项和未完成的工作\n' +
      '4. 保留重要决策、约束和技术要点\n5. 去除重复信息、系统消息、无关细节\n' +
      '6. 输出为结构化的自然语言，可直接作为恢复 prompt 使用\n7. 控制在原文的 20-30% 长度\n\n' +
      '成员: ' + ctx.memberName + ' (' + (ctx.agentType || 'agent') + ')\n\n' +
      '原始上下文 (' + ctx.charCount + ' 字符, ' + ctx.lineCount + ' 行):\n---\n' + ctx.rawText + '\n---\n\n请输出压缩后的恢复摘要：';

    // Build API URL
    var apiUrl = baseUrl.replace(/\/+$/, '');
    if (apiUrl.indexOf('/chat/completions') === -1) {
      apiUrl += '/v1/chat/completions';
      apiUrl = apiUrl.replace(/\/v1\/v1\//, '/v1/');
    }

    var postBody = JSON.stringify({
      model: model,
      messages: [{ role: 'user', content: compressPrompt }],
      max_tokens: 4000,
      temperature: 0.3,
    });

    // Use Node built-in http/https
    var parsedUrl = require('url').parse(apiUrl);
    var httpMod = parsedUrl.protocol === 'https:' ? require('https') : require('http');
    var reqOpts = {
      hostname: parsedUrl.hostname,
      port: parsedUrl.port,
      path: parsedUrl.path,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': 'Bearer ' + apiKey,
        'Content-Length': Buffer.byteLength(postBody),
      },
    };

    var sent = false;
    var apiReq = httpMod.request(reqOpts, function(apiRes) {
      var chunks = [];
      apiRes.on('data', function(c) { chunks.push(c); });
      apiRes.on('end', function() {
        if (sent) return;
        var rawBody = Buffer.concat(chunks).toString('utf-8');
        if (apiRes.statusCode < 200 || apiRes.statusCode >= 300) {
          sent = true;
          return res.status(502).json({ error: 'AI API call failed: ' + apiRes.statusCode, detail: rawBody.slice(0, 500) });
        }
        try {
          var apiData = JSON.parse(rawBody);
          var summary = '';
          if (apiData.choices && apiData.choices[0] && apiData.choices[0].message) {
            summary = apiData.choices[0].message.content || '';
          }
          if (!summary || summary.length < 50) {
            sent = true;
            return res.status(502).json({ error: 'AI returned empty or too short summary' });
          }

          // Save compressed summary
          var snapshotDir = tracker.getSnapshotDir(req.params.id);
          var summaryPath = path.join(snapshotDir, '_compressed_' + req.params.member + '.md');
          fs.writeFileSync(summaryPath, summary, 'utf-8');

          sent = true;
          res.json({
            ok: true,
            originalChars: ctx.charCount,
            compressedChars: summary.length,
            ratio: Math.round((summary.length / ctx.charCount) * 100) + '%',
            summary: summary,
          });
        } catch (parseErr) {
          if (!sent) { sent = true; res.status(502).json({ error: 'Failed to parse AI response', detail: rawBody.slice(0, 300) }); }
        }
      });
    });
    apiReq.on('error', function(e) {
      if (!sent) { sent = true; res.status(502).json({ error: 'AI API request error: ' + e.message }); }
    });
    apiReq.write(postBody);
    apiReq.end();
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Execute member recovery: kill old, write recovery prompt to inbox, update config
app.post('/api/teams/:id/recover/:member/execute', async (req, res) => {
  try {
    const { mode, compressedSummary } = req.body;
    // mode: 'full' | 'compressed' | 'truncated'
    const teamId = req.params.id;
    const memberName = req.params.member;

    tracker.fullScan();

    // Save raw context (always preserve)
    tracker.saveRawContextFile(teamId, memberName);

    // Build recovery prompt based on mode
    let recoveryPrompt;
    if (mode === 'compressed' && compressedSummary) {
      recoveryPrompt = tracker.buildRecoveryPrompt(teamId, memberName, { compressedSummary });
    } else if (mode === 'truncated') {
      recoveryPrompt = tracker.buildRecoveryPrompt(teamId, memberName, { truncate: true });
    } else {
      recoveryPrompt = tracker.buildRecoveryPrompt(teamId, memberName, {});
    }

    if (!recoveryPrompt) {
      return res.status(404).json({ error: 'Failed to build recovery prompt for ' + memberName });
    }

    // Update config: mark old member inactive
    const configPath = path.join(TEAMS_DIR, teamId, 'config.json');
    const config = JSON.parse(fs.readFileSync(configPath, 'utf-8'));
    let oldMember = null;
    for (let i = 0; i < (config.members || []).length; i++) {
      if (config.members[i].name === memberName) {
        oldMember = config.members[i];
        config.members[i].isActive = false;
        config.members[i].recoveredAt = new Date().toISOString();
        break;
      }
    }
    if (!oldMember) return res.status(404).json({ error: 'Member not found: ' + memberName });

    // Write recovery prompt to member's inbox as natural language message
    const inboxDir = path.join(TEAMS_DIR, teamId, 'inboxes');
    if (!fs.existsSync(inboxDir)) fs.mkdirSync(inboxDir, { recursive: true });
    const inboxPath = path.join(inboxDir, memberName + '.json');

    await withFileLock(inboxPath, () => {
      let messages = [];
      try { messages = JSON.parse(fs.readFileSync(inboxPath, 'utf-8')); } catch (e) {}

      // Mark all existing messages as read
      messages = messages.map(m => ({ ...m, read: true }));

      // Add recovery prompt as new unread message from team-lead
      messages.push({
        from: 'team-lead',
        text: recoveryPrompt,
        timestamp: new Date().toISOString(),
        read: false,
        summary: '恢复上下文 - 请继续未完成的任务',
      });

      fs.writeFileSync(inboxPath, JSON.stringify(messages, null, 2));
    });

    // Save updated config
    fs.writeFileSync(configPath, JSON.stringify(config, null, 2));

    broadcast({
      type: 'member_recovered',
      teamId,
      member: memberName,
      mode,
      promptLength: recoveryPrompt.length,
    });

    const isLead = memberName === 'team-lead' || oldMember.agentType === 'team-lead';
    res.json({
      ok: true,
      member: memberName,
      mode,
      isLead,
      leadSessionId: isLead ? config.leadSessionId : undefined,
      promptLength: recoveryPrompt.length,
      promptPreview: recoveryPrompt.slice(0, 300) + (recoveryPrompt.length > 300 ? '...' : ''),
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Update lead session ID (for when old session is dead, e.g. API 500)
app.post('/api/teams/:id/update-lead-session', (req, res) => {
  try {
    const { newSessionId } = req.body;
    if (!newSessionId) return res.status(400).json({ error: 'newSessionId is required' });

    const teamId = req.params.id;
    const configPath = path.join(TEAMS_DIR, teamId, 'config.json');
    if (!fs.existsSync(configPath)) return res.status(404).json({ error: 'Team not found' });

    const config = JSON.parse(fs.readFileSync(configPath, 'utf-8'));
    const oldSessionId = config.leadSessionId;
    config.leadSessionId = newSessionId;
    config.leadSessionUpdatedAt = new Date().toISOString();
    fs.writeFileSync(configPath, JSON.stringify(config, null, 2));

    broadcast({
      type: 'lead_session_updated',
      teamId,
      oldSessionId,
      newSessionId,
    });

    res.json({ ok: true, oldSessionId, newSessionId });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Batch recover all members (one-click team recovery)
app.post('/api/teams/:id/recover-all', (req, res) => {
  (async () => {
    try {
      const teamId = req.params.id;
      const configPath = path.join(TEAMS_DIR, teamId, 'config.json');
      if (!fs.existsSync(configPath)) return res.status(404).json({ error: 'Team not found' });
      const config = JSON.parse(fs.readFileSync(configPath, 'utf-8'));

      tracker.fullScan();

      const results = [];
      for (const m of (config.members || [])) {
        if (m.isActive === false) continue;
        if (m.name === 'team-lead' || m.agentType === 'team-lead') continue;

        const analysis = tracker.analyzeContextSize(teamId, m.name);
        if (analysis.error) {
          results.push({ name: m.name, ok: false, error: analysis.error });
          continue;
        }

        // Save raw context
        tracker.saveRawContextFile(teamId, m.name);

        let recoveryPrompt;
        if (analysis.needsCompression) {
          // Try truncated mode for batch (AI compression is too slow for batch)
          recoveryPrompt = tracker.buildRecoveryPrompt(teamId, m.name, { truncate: true });
        } else {
          recoveryPrompt = tracker.buildRecoveryPrompt(teamId, m.name, {});
        }

        if (!recoveryPrompt) {
          results.push({ name: m.name, ok: false, error: 'No context available' });
          continue;
        }

        // Write to inbox
        const inboxDir = path.join(TEAMS_DIR, teamId, 'inboxes');
        if (!fs.existsSync(inboxDir)) fs.mkdirSync(inboxDir, { recursive: true });
        const inboxPath = path.join(inboxDir, m.name + '.json');

        await withFileLock(inboxPath, () => {
          let messages = [];
          try { messages = JSON.parse(fs.readFileSync(inboxPath, 'utf-8')); } catch (e) {}
          messages = messages.map(msg => ({ ...msg, read: true }));
          messages.push({
            from: 'team-lead',
            text: recoveryPrompt,
            timestamp: new Date().toISOString(),
            read: false,
            summary: '恢复上下文 - 请继续未完成的任务',
          });
          fs.writeFileSync(inboxPath, JSON.stringify(messages, null, 2));
        });

        // Mark inactive
        for (let i = 0; i < config.members.length; i++) {
          if (config.members[i].name === m.name) {
            config.members[i].isActive = false;
            config.members[i].recoveredAt = new Date().toISOString();
            break;
          }
        }

        results.push({
          name: m.name,
          ok: true,
          mode: analysis.needsCompression ? 'truncated' : 'full',
          promptLength: recoveryPrompt.length,
        });
      }

      fs.writeFileSync(configPath, JSON.stringify(config, null, 2));

      broadcast({ type: 'team_recovered', teamId, memberCount: results.filter(r => r.ok).length });

      res.json({ ok: true, results });
    } catch (e) {
      res.status(500).json({ error: e.message });
    }
  })();
});

// ========== Session Manager API ==========
const sessionManager = new SessionManager(CLAUDE_DIR);
sessionManager.initialize();

// Serve sessions page
app.get('/sessions', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'sessions.html'));
});

// List projects
app.get('/api/sessions/projects', (req, res) => {
  try {
    res.json(sessionManager.listProjects());
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Search sessions
app.get('/api/sessions/search', (req, res) => {
  try {
    const results = sessionManager.search(req.query.q, {
      project: req.query.project,
      limit: parseInt(req.query.limit) || 30,
    });
    res.json(results);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Active sessions
app.get('/api/sessions/active', (req, res) => {
  try {
    res.json(sessionManager.getActiveSessions());
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Stats
app.get('/api/sessions/stats', (req, res) => {
  try {
    res.json(sessionManager.getStats());
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Cache stats & control
app.get('/api/sessions/cache', (req, res) => {
  try {
    res.json(sessionManager.getCacheStats());
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/sessions/cache/clear', (req, res) => {
  try {
    sessionManager.clearCache();
    res.json({ ok: true, message: 'All caches cleared' });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// List sessions
app.get('/api/sessions', (req, res) => {
  try {
    res.json(sessionManager.listSessions({
      project: req.query.project,
      sort: req.query.sort || 'timestamp',
      order: req.query.order || 'desc',
      limit: parseInt(req.query.limit) || 100,
      offset: parseInt(req.query.offset) || 0,
    }));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Session summary
app.get('/api/sessions/:id/summary', (req, res) => {
  try {
    const summary = sessionManager.getSessionSummary(req.params.id);
    if (!summary) return res.status(404).json({ error: 'Session not found' });
    res.json(summary);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Session messages (paginated)
app.get('/api/sessions/:id/messages', (req, res) => {
  try {
    const result = sessionManager.getMessages(req.params.id, {
      offset: parseInt(req.query.offset) || 0,
      limit: parseInt(req.query.limit) || 50,
    });
    if (!result) return res.status(404).json({ error: 'Session not found' });
    res.json(result);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Extract context
app.post('/api/sessions/:id/extract-context', (req, res) => {
  try {
    // Force fresh read to guarantee latest data
    sessionManager.refreshSessionMeta(req.params.id);
    sessionManager.evictSessionCache(req.params.id);
    const context = sessionManager.extractContext(req.params.id, req.body || {});
    if (!context) return res.status(404).json({ error: 'Session not found' });
    res.json(context);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Generate recovery (archive + command)
app.post('/api/sessions/:id/recover', (req, res) => {
  try {
    const result = sessionManager.generateRecoveryCommand(req.params.id);
    if (!result) return res.status(404).json({ error: 'Session not found' });
    res.json(result);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Global error handler — catch JSON parse errors, hide stack traces
app.use((err, req, res, next) => {
  if (err.type === 'entity.parse.failed') {
    return res.status(400).json({ error: 'Invalid JSON' });
  }
  console.error('Unhandled error:', err.message);
  res.status(500).json({ error: 'Internal server error' });
});

// Start server
app.listen(PORT, '0.0.0.0', () => {
  console.log(`\n🚀 Claude Teams Monitor running at http://127.0.0.1:${PORT}`);
  console.log(`   Open http://localhost:${PORT} in your browser\n`);
  startWatching();
  tracker.startPolling();
});
