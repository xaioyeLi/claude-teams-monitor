/**
 * Conversation Tracker for Claude Code Teams
 * 
 * Watches JSONL session files in real-time, extracts conversations for
 * Lead + all teammates, stores as readable markdown, and compresses
 * via rolling summaries when conversations get too long.
 * 
 * Storage: /home/teams-monitor/snapshots/{team-name}/
 *   - lead.md
 *   - {teammate-name}.md
 *   - _summary_lead.md  (compressed summary)
 *   - _summary_{teammate}.md
 *   - _recovery.md  (auto-generated recovery prompt)
 *   - _meta.json  (tracking state: file offsets, team config hash, etc.)
 */

const fs = require('fs');
const path = require('path');
const os = require('os');

// ─── Config ───
function detectClaudeDir() {
  if (process.env.CLAUDE_DIR && fs.existsSync(process.env.CLAUDE_DIR)) return process.env.CLAUDE_DIR;
  var candidates = [
    path.join(os.homedir(), '.claude'),
    process.env.APPDATA ? path.join(process.env.APPDATA, 'claude') : null,
  ].filter(Boolean);
  for (var i = 0; i < candidates.length; i++) {
    if (fs.existsSync(candidates[i])) return candidates[i];
  }
  return path.join(os.homedir(), '.claude');
}
const CLAUDE_DIR = detectClaudeDir();
const PROJECTS_DIR = path.join(CLAUDE_DIR, 'projects');
const TEAMS_DIR = path.join(CLAUDE_DIR, 'teams');
const TASKS_DIR = path.join(CLAUDE_DIR, 'tasks');
const SNAPSHOTS_DIR = path.join(__dirname, 'snapshots');

// When raw conversation exceeds this many chars, trigger compression
const COMPRESS_THRESHOLD = 80000;  // ~80KB per member
// Keep this many recent messages verbatim after compression
const KEEP_RECENT = 20;
// Poll interval for JSONL changes (ms)
const POLL_INTERVAL = 3000;

// ─── State ───
// Per-team tracking: { teamId: { members: { name: { offset, msgCount } }, configHash } }
const trackingState = new Map();
// Active watchers
const activeWatchers = new Map();

// ─── Helpers ───

function ensureDir(dir) {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
}

function safeReadJSON(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf-8'));
  } catch (e) {
    return null;
  }
}

function safeReadLines(filePath, fromByte) {
  try {
    const stat = fs.statSync(filePath);
    if (stat.size <= fromByte) return { lines: [], newOffset: fromByte };
    
    const fd = fs.openSync(filePath, 'r');
    const buf = Buffer.alloc(stat.size - fromByte);
    fs.readSync(fd, buf, 0, buf.length, fromByte);
    fs.closeSync(fd);
    
    const text = buf.toString('utf-8');
    const lines = text.replace(/\r\n/g, '\n').split('\n').filter(l => l.trim());
    return { lines, newOffset: stat.size };
  } catch (e) {
    return { lines: [], newOffset: fromByte };
  }
}

/**
 * Parse a JSONL message line into a simplified conversation entry.
 * Returns null for non-conversation messages (snapshots, progress, system, etc.)
 */
function parseJSONLLine(line) {
  let obj;
  try { obj = JSON.parse(line); } catch (e) { return null; }
  
  const type = obj.type;
  if (!type || type === 'file-history-snapshot' || type === 'progress' || type === 'system') {
    return null;
  }
  
  // queue-operation = teams inter-agent messages
  if (type === 'queue-operation') {
    const content = obj.content || '';
    const op = obj.operation || '';
    return {
      type: 'team-event',
      operation: op,
      content: typeof content === 'string' ? content.slice(0, 2000) : JSON.stringify(content).slice(0, 2000),
      timestamp: obj.timestamp,
    };
  }
  
  const msg = obj.message;
  if (!msg || !msg.content) return null;
  
  const entry = {
    type: type, // 'user' or 'assistant'
    role: msg.role || type,
    timestamp: obj.timestamp,
    uuid: obj.uuid,
    agentId: obj.agentId || null,
  };
  
  if (typeof msg.content === 'string') {
    entry.text = msg.content;
  } else if (Array.isArray(msg.content)) {
    const texts = [];
    const tools = [];
    
    for (const block of msg.content) {
      if (block.type === 'text' && block.text) {
        texts.push(block.text);
      } else if (block.type === 'tool_use') {
        const inputStr = JSON.stringify(block.input || {});
        // Truncate large tool inputs
        const truncInput = inputStr.length > 500 ? inputStr.slice(0, 500) + '...' : inputStr;
        tools.push(`[Tool: ${block.name}] ${truncInput}`);
      } else if (block.type === 'tool_result') {
        const resultContent = block.content || '';
        const isError = block.is_error;
        const truncResult = typeof resultContent === 'string' 
          ? (resultContent.length > 300 ? resultContent.slice(0, 300) + '...' : resultContent)
          : JSON.stringify(resultContent).slice(0, 300);
        tools.push(`[Result${isError ? ' ERROR' : ''}] ${truncResult}`);
      } else if (block.type === 'thinking' && block.thinking) {
        // Include thinking but truncated
        const truncThink = block.thinking.length > 500 ? block.thinking.slice(0, 500) + '...' : block.thinking;
        texts.push(`<thinking>${truncThink}</thinking>`);
      }
    }
    
    entry.text = texts.join('\n');
    if (tools.length) entry.tools = tools;
  }
  
  // Skip empty entries
  if (!entry.text && (!entry.tools || !entry.tools.length)) return null;
  
  // Token usage
  if (msg.usage) {
    entry.tokens = {
      input: msg.usage.input_tokens || 0,
      output: msg.usage.output_tokens || 0,
    };
  }
  
  return entry;
}

/**
 * Format a conversation entry as markdown
 */
function entryToMarkdown(entry) {
  const ts = entry.timestamp ? new Date(entry.timestamp).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' }) : '';
  const lines = [];
  
  if (entry.type === 'team-event') {
    lines.push(`> **[团队事件]** ${ts}`);
    lines.push(`> ${entry.operation}: ${entry.content.slice(0, 500)}`);
    lines.push('');
    return lines.join('\n');
  }
  
  const roleLabel = entry.role === 'user' ? '👤 用户' : '🤖 助手';
  const tokenInfo = entry.tokens ? ` (in:${entry.tokens.input} out:${entry.tokens.output})` : '';
  
  lines.push(`### ${roleLabel} ${ts}${tokenInfo}`);
  lines.push('');
  
  if (entry.text) {
    lines.push(entry.text);
    lines.push('');
  }
  
  if (entry.tools && entry.tools.length) {
    lines.push('<details><summary>工具调用 (' + entry.tools.length + ')</summary>');
    lines.push('');
    for (const t of entry.tools) {
      lines.push('```');
      lines.push(t);
      lines.push('```');
    }
    lines.push('</details>');
    lines.push('');
  }
  
  lines.push('---');
  lines.push('');
  return lines.join('\n');
}

// ─── Core: Team Discovery & Tracking ───

/**
 * Discover all active teams and their session mappings
 */
function discoverTeams() {
  if (!fs.existsSync(TEAMS_DIR)) return [];
  
  const teams = [];
  for (const dirName of fs.readdirSync(TEAMS_DIR)) {
    const configPath = path.join(TEAMS_DIR, dirName, 'config.json');
    const config = safeReadJSON(configPath);
    if (!config) continue;
    
    teams.push({
      id: dirName,
      name: config.name || dirName,
      leadSessionId: config.leadSessionId,
      members: (config.members || []).map(m => ({
        name: m.name,
        agentType: m.agentType,
        agentId: m.agentId,
        model: m.model,
        isActive: m.isActive,
      })),
    });
  }
  return teams;
}

/**
 * Find the JSONL file for a session ID across all project dirs
 */
function findSessionJSONL(sessionId) {
  if (!fs.existsSync(PROJECTS_DIR)) return null;
  
  for (const projDir of fs.readdirSync(PROJECTS_DIR)) {
    const fullProjDir = path.join(PROJECTS_DIR, projDir);
    if (!fs.statSync(fullProjDir).isDirectory()) continue;
    
    // Lead session
    const leadPath = path.join(fullProjDir, `${sessionId}.jsonl`);
    if (fs.existsSync(leadPath)) return { path: leadPath, projectDir: fullProjDir };
  }
  return null;
}

/**
 * Find teammate JSONL files by scanning project dirs for sessions
 * whose first message contains <teammate-message> or mentions a known member name.
 * 
 * Teams spawn teammates as independent claude processes (via tmux),
 * so each teammate gets its own session JSONL — NOT in a subagents/ dir.
 * We identify them by:
 *   1. First message contains <teammate-message teammate_id="team-lead">
 *   2. First message content mentions a known member name pattern
 */
function findTeammateJSONLs(teamId, memberNames) {
  if (!fs.existsSync(PROJECTS_DIR)) return [];
  
  var results = []; // { path, memberName, sessionId, createdAt }
  
  // Build regex patterns for member identification
  var memberPatterns = memberNames
    .filter(function(n) { return n !== 'team-lead'; })
    .map(function(n) {
      return { name: n, re: new RegExp(n.replace(/-/g, '[\\-_\\s]?'), 'i') };
    });
  
  if (!memberPatterns.length) return results;
  
  // Check meta for already-identified sessions to avoid re-scanning every file
  var meta = loadMeta(teamId);
  var knownFiles = {};
  for (var mk in (meta.members || {})) {
    if (meta.members[mk].filePath) {
      knownFiles[meta.members[mk].filePath] = mk;
    }
  }
  
  var projDirs = fs.readdirSync(PROJECTS_DIR);
  for (var pi = 0; pi < projDirs.length; pi++) {
    var fullProjDir = path.join(PROJECTS_DIR, projDirs[pi]);
    try {
      if (!fs.statSync(fullProjDir).isDirectory()) continue;
    } catch (e) { continue; }
    
    var files = fs.readdirSync(fullProjDir);
    for (var fi = 0; fi < files.length; fi++) {
      var f = files[fi];
      if (!f.endsWith('.jsonl')) continue;
      var filePath = path.join(fullProjDir, f);
      var sessionId = f.replace('.jsonl', '');
      
      // If already known from meta, reuse mapping without re-reading file
      if (knownFiles[filePath]) {
        var knownKey = knownFiles[filePath];
        var baseName = knownKey.split(':')[0];
        if (baseName !== 'lead') {
          results.push({
            path: filePath,
            memberName: baseName,
            sessionId: sessionId,
            createdAt: fs.statSync(filePath).ctimeMs,
          });
        }
        continue;
      }
      
      try {
        var stat = fs.statSync(filePath);
        if (stat.size < 50) continue; // skip tiny/empty files
        var readSize = Math.min(4096, stat.size);
        var fd = fs.openSync(filePath, 'r');
        var buf = Buffer.alloc(readSize);
        fs.readSync(fd, buf, 0, readSize, 0);
        fs.closeSync(fd);
        
        var text = buf.toString('utf-8');
        var firstLines = text.split('\n').filter(function(l) { return l.trim(); });
        if (!firstLines.length) continue;
        
        // Find first user message content
        var firstUserContent = '';
        for (var li = 0; li < Math.min(firstLines.length, 3); li++) {
          try {
            var obj = JSON.parse(firstLines[li]);
            if (obj.type === 'user') {
              var msg = obj.message || {};
              firstUserContent = typeof msg.content === 'string' ? msg.content : '';
              break;
            }
          } catch (e2) {}
        }
        
        if (!firstUserContent) continue;
        
        // Must be a teammate session (has <teammate-message> tag)
        if (firstUserContent.indexOf('<teammate-message') === -1) continue;
        
        // Identify which member by name pattern
        var matchedName = null;
        for (var j = 0; j < memberPatterns.length; j++) {
          if (memberPatterns[j].re.test(firstUserContent)) {
            matchedName = memberPatterns[j].name;
            break;
          }
        }
        
        // Fallback: match by name in parentheses (Chinese or English)
        if (!matchedName) {
          for (var j2 = 0; j2 < memberPatterns.length; j2++) {
            var n = memberPatterns[j2].name;
            if (firstUserContent.indexOf('（' + n + '）') !== -1 ||
                firstUserContent.indexOf('(' + n + ')') !== -1) {
              matchedName = n;
              break;
            }
          }
        }
        
        if (matchedName) {
          results.push({
            path: filePath,
            memberName: matchedName,
            sessionId: sessionId,
            createdAt: stat.ctimeMs,
          });
        }
      } catch (e) {}
    }
    
    // Also check subagents/ directories
    for (var si = 0; si < files.length; si++) {
      var subDir = path.join(fullProjDir, files[si], 'subagents');
      try {
        if (!fs.existsSync(subDir) || !fs.statSync(subDir).isDirectory()) continue;
      } catch (e) { continue; }
      
      var saFiles = fs.readdirSync(subDir);
      for (var sfi = 0; sfi < saFiles.length; sfi++) {
        if (!saFiles[sfi].endsWith('.jsonl')) continue;
        var saPath = path.join(subDir, saFiles[sfi]);
        
        if (knownFiles[saPath]) {
          var saKnown = knownFiles[saPath].split(':')[0];
          if (saKnown !== 'lead') {
            results.push({
              path: saPath,
              memberName: saKnown,
              sessionId: saFiles[sfi].replace('.jsonl', ''),
              createdAt: fs.statSync(saPath).ctimeMs,
            });
          }
          continue;
        }
        
        try {
          var saFd = fs.openSync(saPath, 'r');
          var saBuf = Buffer.alloc(Math.min(4096, fs.statSync(saPath).size));
          fs.readSync(saFd, saBuf, 0, saBuf.length, 0);
          fs.closeSync(saFd);
          
          var saText = saBuf.toString('utf-8');
          var saFirstLine = saText.split('\n')[0];
          var saObj = JSON.parse(saFirstLine);
          var saContent = '';
          if (saObj.message && typeof saObj.message.content === 'string') {
            saContent = saObj.message.content;
          }
          
          var saMatch = null;
          for (var k = 0; k < memberPatterns.length; k++) {
            if (memberPatterns[k].re.test(saContent)) {
              saMatch = memberPatterns[k].name;
              break;
            }
          }
          
          if (saMatch) {
            results.push({
              path: saPath,
              memberName: saMatch,
              sessionId: saFiles[sfi].replace('.jsonl', ''),
              createdAt: fs.statSync(saPath).ctimeMs,
            });
          }
        } catch (e) {}
      }
    }
  }
  
  return results;
}
// ─── Core: Snapshot Management ───

/**
 * Get or create snapshot directory for a team
 */
function getSnapshotDir(teamId) {
  const dir = path.join(SNAPSHOTS_DIR, teamId);
  ensureDir(dir);
  return dir;
}

/**
 * Load tracking metadata for a team
 */
function loadMeta(teamId) {
  const metaPath = path.join(getSnapshotDir(teamId), '_meta.json');
  return safeReadJSON(metaPath) || {
    teamId,
    members: {},  // { memberName: { filePath, byteOffset, msgCount } }
    lastUpdate: null,
    compressionCount: 0,
  };
}

/**
 * Save tracking metadata
 */
function saveMeta(teamId, meta) {
  const metaPath = path.join(getSnapshotDir(teamId), '_meta.json');
  meta.lastUpdate = new Date().toISOString();
  fs.writeFileSync(metaPath, JSON.stringify(meta, null, 2));
}

/**
 * Append new conversation entries to a member's markdown file
 */
function appendConversation(teamId, memberName, entries) {
  if (!entries.length) return;
  
  const snapshotDir = getSnapshotDir(teamId);
  const mdPath = path.join(snapshotDir, `${memberName}.md`);
  
  // Create header if file doesn't exist
  if (!fs.existsSync(mdPath)) {
    const header = `# ${memberName} 对话记录\n\n团队: ${teamId}\n生成时间: ${new Date().toISOString()}\n\n---\n\n`;
    fs.writeFileSync(mdPath, header);
  }
  
  const newContent = entries.map(e => entryToMarkdown(e)).join('');
  fs.appendFileSync(mdPath, newContent);
  
  return mdPath;
}

/**
 * Check if a member's conversation needs compression
 */
function needsCompression(teamId, memberName) {
  const mdPath = path.join(getSnapshotDir(teamId), `${memberName}.md`);
  try {
    const stat = fs.statSync(mdPath);
    return stat.size > COMPRESS_THRESHOLD;
  } catch (e) {
    return false;
  }
}

/**
 * Compress a conversation file: keep summary + recent messages
 * This is a LOCAL compression (no AI call) — splits into summary section + recent
 */
function compressConversation(teamId, memberName) {
  const snapshotDir = getSnapshotDir(teamId);
  const mdPath = path.join(snapshotDir, `${memberName}.md`);
  const summaryPath = path.join(snapshotDir, `_summary_${memberName}.md`);
  
  if (!fs.existsSync(mdPath)) return;
  
  const content = fs.readFileSync(mdPath, 'utf-8');
  const sections = content.split('\n---\n');
  
  if (sections.length <= KEEP_RECENT + 5) return; // Not enough to compress
  
  // Split: older messages → summary, recent → keep verbatim
  const header = sections[0];
  const olderSections = sections.slice(1, -KEEP_RECENT);
  const recentSections = sections.slice(-KEEP_RECENT);
  
  // Build summary from older sections (extract key info)
  const summaryEntries = [];
  for (const sec of olderSections) {
    // Extract role and first meaningful line
    const lines = sec.trim().split('\n').filter(l => l.trim());
    if (!lines.length) continue;
    
    const firstLine = lines[0];
    // Get the actual content (skip tool details)
    const contentLines = lines.filter(l => 
      !l.startsWith('<details>') && !l.startsWith('</details>') && 
      !l.startsWith('```') && !l.startsWith('[Tool:') && !l.startsWith('[Result')
    );
    
    if (contentLines.length > 0) {
      // Keep first 2 lines of content as summary
      const summary = contentLines.slice(0, 3).join(' ').slice(0, 300);
      summaryEntries.push(summary);
    }
  }
  
  // Write summary file (append to existing)
  const summaryHeader = `\n\n## 压缩摘要 (${new Date().toISOString()})\n\n`;
  const summaryContent = summaryEntries.map((s, i) => `${i + 1}. ${s}`).join('\n');
  fs.appendFileSync(summaryPath, summaryHeader + summaryContent + '\n');
  
  // Rewrite main file with header + recent only
  const newContent = header + '\n---\n' + 
    `\n> ⚠️ 历史对话已压缩，完整摘要见 _summary_${memberName}.md\n\n---\n` +
    recentSections.join('\n---\n');
  fs.writeFileSync(mdPath, newContent);
  
  const meta = loadMeta(teamId);
  meta.compressionCount = (meta.compressionCount || 0) + 1;
  saveMeta(teamId, meta);
  
  console.log(`[Tracker] Compressed ${memberName}@${teamId}: ${olderSections.length} sections → summary`);
}

// ─── Core: Recovery Prompt Generation ───

/**
 * Generate a recovery prompt for a team that can be used to restore context
 */
function generateRecoveryPrompt(teamId) {
  const snapshotDir = getSnapshotDir(teamId);
  const configPath = path.join(TEAMS_DIR, teamId, 'config.json');
  const config = safeReadJSON(configPath);
  if (!config) return null;
  
  const lines = [];
  lines.push(`# 团队恢复文档: ${config.name || teamId}`);
  lines.push(`\n生成时间: ${new Date().toISOString()}`);
  lines.push(`\n## 团队配置\n`);
  lines.push(`- Lead Session: ${config.leadSessionId}`);
  lines.push(`- 成员数: ${(config.members || []).length}`);
  
  for (const m of config.members || []) {
    lines.push(`- **${m.name}** (${m.agentType}): model=${m.model}, active=${m.isActive}`);
  }
  
  // Include task status
  const taskDir = path.join(TASKS_DIR, teamId);
  if (fs.existsSync(taskDir)) {
    lines.push(`\n## 任务状态\n`);
    for (const f of fs.readdirSync(taskDir).sort()) {
      if (!f.endsWith('.json')) continue;
      const task = safeReadJSON(path.join(taskDir, f));
      if (task) {
        lines.push(`- Task #${task.id || f}: **${task.status}** — ${task.subject || ''}`);
        if (task.owner) lines.push(`  Owner: ${task.owner}`);
      }
    }
  }
  
  // Lead conversation summary
  lines.push(`\n## Lead 对话摘要\n`);
  
  var leadSummaryPath = path.join(snapshotDir, '_summary_lead.md');
  var leadMdPath = path.join(snapshotDir, 'lead.md');
  
  if (fs.existsSync(leadSummaryPath)) {
    var summary = fs.readFileSync(leadSummaryPath, 'utf-8');
    var summSections = summary.split('## 压缩摘要');
    if (summSections.length > 1) {
      lines.push(summSections[summSections.length - 1].slice(0, 3000));
    }
  }
  if (fs.existsSync(leadMdPath)) {
    var leadContent = fs.readFileSync(leadMdPath, 'utf-8');
    lines.push(`\n**Lead 最近对话:**\n`);
    lines.push(leadContent.slice(-2000));
  }
  
  // Inbox-based communication summary (most valuable for recovery)
  lines.push(`\n## 团队通信记录\n`);
  
  // team-lead inbox = all messages FROM teammates TO lead
  var leadInboxPath = path.join(snapshotDir, 'inbox_team-lead.md');
  if (fs.existsSync(leadInboxPath)) {
    var leadInbox = fs.readFileSync(leadInboxPath, 'utf-8');
    lines.push(`### 队友 → Lead 的消息（最近）\n`);
    lines.push(leadInbox.slice(-4000));
  }
  
  // Each member's inbox = messages FROM lead/others TO that member
  for (const m of config.members || []) {
    if (m.name === 'team-lead') continue;
    var memberInboxPath = path.join(snapshotDir, 'inbox_' + m.name + '.md');
    if (fs.existsSync(memberInboxPath)) {
      var memberInbox = fs.readFileSync(memberInboxPath, 'utf-8');
      lines.push(`\n### → ${m.name} 的消息（最近）\n`);
      lines.push(memberInbox.slice(-2000));
    }
  }
  
  // Generate per-member recovery prompts
  lines.push(`\n## 恢复 Prompt（可直接用于 spawn）\n`);
  
  for (const m of config.members || []) {
    if (m.agentType === 'team-lead') continue;
    
    lines.push(`\n### ${m.name} 恢复 Prompt\n`);
    lines.push('```');
    lines.push(`你是恢复重建的 ${m.name}（${m.agentType}）。`);
    lines.push(`团队因会话中断正在重建，以下是你之前的工作上下文：`);
    lines.push('');
    
    // Messages sent TO this member (instructions from lead)
    var mInboxPath = path.join(snapshotDir, 'inbox_' + m.name + '.md');
    if (fs.existsSync(mInboxPath)) {
      var mInbox = fs.readFileSync(mInboxPath, 'utf-8');
      lines.push(`【收到的指令和消息】`);
      lines.push(mInbox.slice(-2000));
      lines.push('');
    }
    
    // Messages this member sent TO lead (their work output)
    if (fs.existsSync(leadInboxPath)) {
      var allToLead = fs.readFileSync(leadInboxPath, 'utf-8');
      // Extract sections from this member
      var memberSections = [];
      var sectionRegex = new RegExp('### ' + m.name.replace(/-/g, '\\-') + ' → team-lead\\n([\\s\\S]*?)(?=\\n### |$)', 'g');
      var match;
      while ((match = sectionRegex.exec(allToLead)) !== null) {
        memberSections.push(match[1].trim());
      }
      if (memberSections.length) {
        lines.push(`【你之前发送给 Lead 的消息】`);
        // Take last few sections
        var recentSections = memberSections.slice(-3).join('\n---\n');
        lines.push(recentSections.slice(-2000));
        lines.push('');
      }
    }
    
    lines.push(`请基于以上上下文恢复工作状态，继续未完成的任务。`);
    lines.push('```');
  }
  
  const recoveryContent = lines.join('\n');
  const recoveryPath = path.join(snapshotDir, '_recovery.md');
  fs.writeFileSync(recoveryPath, recoveryContent);
  
  return recoveryPath;
}

// ─── Core: JSONL Polling & Incremental Processing ───

/**
 * Process new lines from a JSONL file for a specific member
 */
function processNewLines(teamId, memberName, filePath) {
  const meta = loadMeta(teamId);
  if (!meta.members[memberName]) {
    meta.members[memberName] = { filePath, byteOffset: 0, msgCount: 0 };
  }
  
  const memberMeta = meta.members[memberName];
  // Keep filePath up to date
  memberMeta.filePath = filePath;
  const { lines, newOffset } = safeReadLines(filePath, memberMeta.byteOffset);
  
  if (!lines.length) return 0;
  
  const entries = [];
  for (const line of lines) {
    const entry = parseJSONLLine(line);
    if (entry) entries.push(entry);
  }
  
  if (entries.length) {
    appendConversation(teamId, memberName, entries);
    
    // Check compression
    if (needsCompression(teamId, memberName)) {
      compressConversation(teamId, memberName);
    }
  }
  
  memberMeta.byteOffset = newOffset;
  memberMeta.msgCount += entries.length;
  saveMeta(teamId, meta);
  
  return entries.length;
}

/**
 * Full scan: discover teams, find JSONL files, process incrementally
 */
/**
 * Process inbox file (JSON array of messages between teammates).
 * Each message: { from, text, ... }
 * The inbox filename indicates the recipient (e.g. team-lead.json = messages TO team-lead).
 */
function processInbox(teamId, inboxName, inboxPath) {
  var meta = loadMeta(teamId);
  var trackKey = 'inbox:' + inboxName;
  
  if (!meta.members[trackKey]) {
    meta.members[trackKey] = { filePath: inboxPath, msgIndex: 0, msgCount: 0 };
  }
  
  var memberMeta = meta.members[trackKey];
  memberMeta.filePath = inboxPath;
  
  // Read the JSON array
  var messages;
  try {
    messages = JSON.parse(fs.readFileSync(inboxPath, 'utf-8'));
  } catch (e) {
    return 0;
  }
  
  if (!Array.isArray(messages)) return 0;
  
  // Only process new messages since last index
  var startIdx = memberMeta.msgIndex || 0;
  if (startIdx >= messages.length) return 0;
  
  var newMessages = messages.slice(startIdx);
  var entries = [];
  
  for (var i = 0; i < newMessages.length; i++) {
    var msg = newMessages[i];
    
    // Skip system notifications (idle_notification, etc.)
    if (msg.type && msg.type !== 'message') continue;
    
    var from = msg.from || 'unknown';
    var to = inboxName; // recipient is the inbox owner
    var text = msg.text || msg.content || '';
    
    if (!text || text.length < 5) continue;
    
    // Skip JSON-encoded system messages embedded in text
    if (text.charAt(0) === '{') {
      try {
        var inner = JSON.parse(text);
        if (inner.type === 'idle_notification' || inner.type === 'system') continue;
      } catch (e) { /* not JSON, treat as normal text */ }
    }
    
    entries.push({
      role: 'inbox',
      from: from,
      to: to,
      content: text,
      timestamp: msg.timestamp || null,
    });
  }
  
  if (entries.length) {
    // Write as markdown
    var snapshotDir = getSnapshotDir(teamId);
    var mdPath = path.join(snapshotDir, trackKey.replace(/:/g, '_') + '.md');
    
    var md = '';
    for (var j = 0; j < entries.length; j++) {
      var e = entries[j];
      md += '\n### ' + e.from + ' → ' + e.to + '\n';
      md += e.content + '\n';
    }
    
    fs.appendFileSync(mdPath, md, 'utf-8');
  }
  
  memberMeta.msgIndex = messages.length;
  memberMeta.msgCount += entries.length;
  saveMeta(teamId, meta);
  
  return entries.length;
}

function fullScan() {
  const teams = discoverTeams();
  let totalNew = 0;
  
  for (const team of teams) {
    if (!team.leadSessionId) continue;
    
    // Process Lead's JSONL
    const leadFile = findSessionJSONL(team.leadSessionId);
    if (leadFile) {
      totalNew += processNewLines(team.id, 'lead', leadFile.path);
    }
    
    // Process inbox files (authoritative cross-member communication)
    var inboxDir = path.join(TEAMS_DIR, team.id, 'inboxes');
    if (fs.existsSync(inboxDir)) {
      var inboxFiles = fs.readdirSync(inboxDir);
      for (var i = 0; i < inboxFiles.length; i++) {
        if (!inboxFiles[i].endsWith('.json')) continue;
        var inboxName = inboxFiles[i].replace('.json', '');
        var inboxPath = path.join(inboxDir, inboxFiles[i]);
        totalNew += processInbox(team.id, inboxName, inboxPath);
      }
    }
    
    // Generate recovery prompt if we have data
    if (totalNew > 0) {
      generateRecoveryPrompt(team.id);
    }
  }
  
  return totalNew;
}

// ─── Rename Sync ───

/**
 * Sync snapshot directory names with team names
 * Called when a team is renamed via the monitor UI
 */
function syncSnapshotDirName(oldTeamId, newTeamId) {
  // Sanitize: reject path traversal and unsafe characters
  if (!newTeamId || /[\/\\]|\.\./.test(newTeamId)) {
    console.error(`[Tracker] Rejected unsafe snapshot dir name: ${newTeamId}`);
    return false;
  }

  const oldDir = path.join(SNAPSHOTS_DIR, oldTeamId);
  const newDir = path.join(SNAPSHOTS_DIR, newTeamId);

  // Ensure newDir is still inside SNAPSHOTS_DIR
  if (!path.resolve(newDir).startsWith(path.resolve(SNAPSHOTS_DIR) + path.sep)) {
    console.error(`[Tracker] Path traversal blocked: ${newTeamId}`);
    return false;
  }
  
  try {
    if (fs.existsSync(oldDir) && !fs.existsSync(newDir)) {
      fs.renameSync(oldDir, newDir);
      // Update _meta.json teamId
      const metaPath = path.join(newDir, '_meta.json');
      if (fs.existsSync(metaPath)) {
        try {
          const meta = JSON.parse(fs.readFileSync(metaPath, 'utf-8'));
          meta.teamId = newTeamId;
          fs.writeFileSync(metaPath, JSON.stringify(meta, null, 2));
        } catch (e) {
          console.error(`[Tracker] Failed to update _meta.json: ${e.message}`);
        }
      }
      console.log(`[Tracker] Renamed snapshot dir: ${oldTeamId} → ${newTeamId}`);
      return true;
    }
  } catch (e) {
    console.error(`[Tracker] Failed to rename snapshot dir: ${e.message}`);
  }
  return false;
}

// ─── Polling Loop ───

let pollTimer = null;

function startPolling() {
  console.log(`[Tracker] Starting conversation tracker (poll every ${POLL_INTERVAL}ms)`);
  ensureDir(SNAPSHOTS_DIR);
  
  // Initial scan
  const count = fullScan();
  console.log(`[Tracker] Initial scan: ${count} new messages processed`);
  
  // Periodic polling
  pollTimer = setInterval(() => {
    try {
      fullScan();
    } catch (e) {
      console.error('[Tracker] Poll error:', e.message);
    }
  }, POLL_INTERVAL);
}

function stopPolling() {
  if (pollTimer) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
  console.log('[Tracker] Stopped');
}

// ─── Recovery: Generate context for member replacement / team restart ───

/**
 * Generate a recovery context prompt for a specific member.
 * Used when replacing a crashed member or restarting the team.
 * 
 * @param {string} teamId - Team directory name
 * @param {string} memberName - Member to generate context for
 * @param {object} opts - Options
 * @param {string} opts.oldMemberName - If replacing, the old member's name (to pull their inbox)
 * @param {boolean} opts.includeTaskContext - Include task assignments (default true)
 * @returns {string} Recovery prompt text ready for spawn
 */
function generateMemberRecoveryContext(teamId, memberName, opts) {
  opts = opts || {};
  var oldName = opts.oldMemberName || memberName;
  var includeTaskContext = opts.includeTaskContext !== false;
  
  var configPath = path.join(TEAMS_DIR, teamId, 'config.json');
  var config = safeReadJSON(configPath);
  if (!config) return null;
  
  // Find the member definition
  var memberDef = null;
  for (var i = 0; i < (config.members || []).length; i++) {
    var m = config.members[i];
    if (m.name === memberName || m.name === oldName) {
      memberDef = m;
      break;
    }
  }
  
  var snapshotDir = getSnapshotDir(teamId);
  var lines = [];
  
  lines.push('你是恢复重建的 ' + memberName + '（' + (memberDef ? memberDef.agentType : memberName) + '）。');
  lines.push('团队因会话中断正在重建，以下是你之前的工作上下文：');
  lines.push('');
  
  // 1. Messages sent TO this member (instructions from lead/others)
  var inboxPath = path.join(snapshotDir, 'inbox_' + oldName + '.md');
  if (fs.existsSync(inboxPath)) {
    var inbox = fs.readFileSync(inboxPath, 'utf-8');
    // Take last portion to stay within context limits
    var inboxContent = inbox.length > 6000 ? inbox.slice(-6000) : inbox;
    lines.push('【收到的指令和消息】');
    lines.push(inboxContent);
    lines.push('');
  }
  
  // 2. Messages this member sent TO lead (their work output)
  var leadInboxPath = path.join(snapshotDir, 'inbox_team-lead.md');
  if (fs.existsSync(leadInboxPath)) {
    var allToLead = fs.readFileSync(leadInboxPath, 'utf-8');
    var memberSections = [];
    var escapedName = oldName.replace(/[-\/\\^$*+?.()|[\]{}]/g, '\\$&');
    var sectionRegex = new RegExp('### ' + escapedName + ' → team-lead\\n([\\s\\S]*?)(?=\\n### |$)', 'g');
    var match;
    while ((match = sectionRegex.exec(allToLead)) !== null) {
      memberSections.push(match[1].trim());
    }
    if (memberSections.length) {
      lines.push('【你之前发送给 Lead 的工作成果】');
      var recentSections = memberSections.slice(-5).join('\n---\n');
      lines.push(recentSections.length > 4000 ? recentSections.slice(-4000) : recentSections);
      lines.push('');
    }
  }
  
  // 3. Task context
  if (includeTaskContext) {
    var taskDir = path.join(TASKS_DIR, teamId);
    if (fs.existsSync(taskDir)) {
      var memberTasks = [];
      for (var f of fs.readdirSync(taskDir).sort()) {
        if (!f.endsWith('.json')) continue;
        var task = safeReadJSON(path.join(taskDir, f));
        if (task && (task.owner === oldName || task.owner === memberName || task.assignee === oldName)) {
          memberTasks.push(task);
        }
      }
      if (memberTasks.length) {
        lines.push('【你负责的任务】');
        for (var t = 0; t < memberTasks.length; t++) {
          var tk = memberTasks[t];
          lines.push('- Task #' + (tk.id || t) + ': ' + (tk.status || 'unknown') + ' — ' + (tk.subject || tk.description || ''));
        }
        lines.push('');
      }
    }
  }
  
  lines.push('请基于以上上下文恢复工作状态，继续未完成的任务。');
  if (oldName !== memberName) {
    lines.push('注意：你是 ' + oldName + ' 的替代者（' + memberName + '），请继承其所有工作。');
  }
  
  return lines.join('\n');
}

/**
 * Generate recovery contexts for ALL members in a team (for full restart).
 * Returns a map of memberName → recoveryPrompt.
 */
function generateTeamRecoveryContexts(teamId) {
  var configPath = path.join(TEAMS_DIR, teamId, 'config.json');
  var config = safeReadJSON(configPath);
  if (!config) return null;
  
  // Make sure snapshots are up to date
  fullScan();
  
  var contexts = {};
  for (var i = 0; i < (config.members || []).length; i++) {
    var m = config.members[i];
    if (m.agentType === 'team-lead') {
      // Lead gets a special recovery context
      contexts[m.name] = generateLeadRecoveryContext(teamId, config);
    } else {
      contexts[m.name] = generateMemberRecoveryContext(teamId, m.name);
    }
  }
  
  return contexts;
}

/**
 * Generate recovery context specifically for the team lead.
 */
function generateLeadRecoveryContext(teamId, config) {
  config = config || safeReadJSON(path.join(TEAMS_DIR, teamId, 'config.json'));
  if (!config) return null;
  
  var snapshotDir = getSnapshotDir(teamId);
  var lines = [];
  
  lines.push('你是恢复重建的 team-lead。团队因会话中断正在重建。');
  lines.push('');
  
  // Team structure
  lines.push('【团队配置】');
  lines.push('团队: ' + (config.name || teamId));
  lines.push('成员:');
  for (var i = 0; i < (config.members || []).length; i++) {
    var m = config.members[i];
    lines.push('- ' + m.name + ' (' + m.agentType + ') model=' + m.model);
  }
  lines.push('');
  
  // Task status
  var taskDir = path.join(TASKS_DIR, teamId);
  if (fs.existsSync(taskDir)) {
    lines.push('【任务状态】');
    for (var f of fs.readdirSync(taskDir).sort()) {
      if (!f.endsWith('.json')) continue;
      var task = safeReadJSON(path.join(taskDir, f));
      if (task) {
        lines.push('- Task #' + (task.id || f) + ': ' + (task.status || '?') + ' — ' + (task.subject || ''));
        if (task.owner) lines.push('  Owner: ' + task.owner);
      }
    }
    lines.push('');
  }
  
  // Lead summary
  var summaryPath = path.join(snapshotDir, '_summary_lead.md');
  if (fs.existsSync(summaryPath)) {
    var summary = fs.readFileSync(summaryPath, 'utf-8');
    var sections = summary.split('## 压缩摘要');
    if (sections.length > 1) {
      lines.push('【历史工作摘要】');
      lines.push(sections[sections.length - 1].slice(0, 4000));
      lines.push('');
    }
  }
  
  // Recent lead conversation
  var leadMdPath = path.join(snapshotDir, 'lead.md');
  if (fs.existsSync(leadMdPath)) {
    var leadContent = fs.readFileSync(leadMdPath, 'utf-8');
    lines.push('【最近对话】');
    lines.push(leadContent.slice(-3000));
    lines.push('');
  }
  
  // Recent inbox messages (what teammates reported)
  var leadInboxPath = path.join(snapshotDir, 'inbox_team-lead.md');
  if (fs.existsSync(leadInboxPath)) {
    var leadInbox = fs.readFileSync(leadInboxPath, 'utf-8');
    lines.push('【队友最近汇报】');
    lines.push(leadInbox.slice(-4000));
    lines.push('');
  }
  
  lines.push('请恢复工作状态，检查各队友进度，继续推进未完成的任务。');
  
  return lines.join('\n');
}

/**
 * Replace a team member: update config, generate recovery context for the new member.
 * Does NOT actually spawn the new session — returns the data needed for the caller to do so.
 * 
 * @param {string} teamId
 * @param {string} oldMemberName - Member to replace
 * @param {object} opts
 * @param {string} opts.newName - New member name (default: oldName + '-2')
 * @param {string} opts.model - Model override
 * @returns {object} { newMember, recoveryPrompt, configUpdated }
 */
function prepareMemberReplacement(teamId, oldMemberName, opts) {
  opts = opts || {};
  var configPath = path.join(TEAMS_DIR, teamId, 'config.json');
  var config = safeReadJSON(configPath);
  if (!config) return { error: 'Team not found' };
  
  // Find old member
  var oldMember = null;
  var oldIndex = -1;
  for (var i = 0; i < (config.members || []).length; i++) {
    if (config.members[i].name === oldMemberName) {
      oldMember = config.members[i];
      oldIndex = i;
      break;
    }
  }
  if (!oldMember) return { error: 'Member not found: ' + oldMemberName };
  
  // Generate new name
  var newName = opts.newName || oldMemberName + '-2';
  // If -2 already exists, try -3, -4...
  var existingNames = (config.members || []).map(function(m) { return m.name; });
  if (existingNames.indexOf(newName) !== -1) {
    var suffix = 2;
    var baseName = oldMemberName.replace(/-\d+$/, '');
    while (existingNames.indexOf(baseName + '-' + suffix) !== -1) suffix++;
    newName = baseName + '-' + suffix;
  }
  
  // Make sure snapshots are current
  fullScan();
  
  // Generate recovery context using old member's inbox data
  var recoveryPrompt = generateMemberRecoveryContext(teamId, newName, {
    oldMemberName: oldMemberName,
  });
  
  // Build new member definition
  var newMember = {
    agentId: newName + '@' + teamId,
    name: newName,
    agentType: oldMember.agentType,
    model: opts.model || oldMember.model,
    prompt: recoveryPrompt,
    color: oldMember.color,
    planModeRequired: oldMember.planModeRequired || false,
    joinedAt: Date.now(),
    cwd: oldMember.cwd,
    subscriptions: oldMember.subscriptions || [],
    backendType: oldMember.backendType || 'tmux',
    isActive: true,
    mode: oldMember.mode || 'acceptEdits',
    replacedMember: oldMemberName,
  };
  
  // Mark old member as inactive, add new member
  config.members[oldIndex].isActive = false;
  config.members[oldIndex].replacedBy = newName;
  config.members[oldIndex].replacedAt = new Date().toISOString();
  config.members.push(newMember);
  
  // Write updated config
  fs.writeFileSync(configPath, JSON.stringify(config, null, 2));
  
  return {
    newMember: newMember,
    recoveryPrompt: recoveryPrompt,
    configUpdated: true,
    oldMember: {
      name: oldMemberName,
      agentType: oldMember.agentType,
      markedInactive: true,
    },
  };
}

/**
 * Prepare full team restart: generate recovery contexts for all members.
 * Does NOT actually restart — returns the data needed for the caller.
 * 
 * @param {string} teamId
 * @returns {object} { members: [{ name, agentType, recoveryPrompt, model, cwd }] }
 */
function prepareTeamRestart(teamId) {
  var configPath = path.join(TEAMS_DIR, teamId, 'config.json');
  var config = safeReadJSON(configPath);
  if (!config) return { error: 'Team not found' };
  
  // Make sure snapshots are current
  fullScan();
  
  var contexts = generateTeamRecoveryContexts(teamId);
  if (!contexts) return { error: 'Failed to generate recovery contexts' };
  
  var members = [];
  for (var i = 0; i < (config.members || []).length; i++) {
    var m = config.members[i];
    // Skip already-replaced members
    if (m.isActive === false && m.replacedBy) continue;
    
    members.push({
      name: m.name,
      agentType: m.agentType,
      agentId: m.agentId,
      model: m.model,
      cwd: m.cwd,
      color: m.color,
      backendType: m.backendType,
      recoveryPrompt: contexts[m.name] || null,
      isLead: m.agentType === 'team-lead',
    });
  }
  
  return {
    teamId: teamId,
    teamName: config.name || teamId,
    members: members,
    generatedAt: new Date().toISOString(),
  };
}

// ─── Recovery: Structured Context Extraction ───

/**
 * Extract structured context for a member, filtering noise and organizing by importance.
 * Returns { rawText, lineCount, charCount, sections } for the caller to decide compression.
 *
 * @param {string} teamId
 * @param {string} memberName
 * @returns {object|null}
 */
function extractStructuredContext(teamId, memberName) {
  var configPath = path.join(TEAMS_DIR, teamId, 'config.json');
  var config = safeReadJSON(configPath);
  if (!config) return null;

  var memberDef = null;
  for (var i = 0; i < (config.members || []).length; i++) {
    if (config.members[i].name === memberName) { memberDef = config.members[i]; break; }
  }

  var snapshotDir = getSnapshotDir(teamId);
  var sections = [];

  // --- Section 1: Identity ---
  var identity = '你是 ' + memberName + '（' + (memberDef ? memberDef.agentType : memberName) + '）。\n' +
    '团队因会话中断正在重建，以下是你之前的工作上下文。请基于这些信息恢复工作状态，继续未完成的任务。';
  sections.push({ label: 'identity', priority: 1, text: identity });

  // --- Section 2: Original spawn prompt (from config) ---
  if (memberDef && memberDef.prompt) {
    sections.push({ label: 'original_prompt', priority: 2, text: '【原始任务 Prompt】\n' + memberDef.prompt });
  }

  // --- Section 3: Task assignments ---
  var taskDir = path.join(TASKS_DIR, teamId);
  if (fs.existsSync(taskDir)) {
    var memberTasks = [];
    try {
      var taskFiles = fs.readdirSync(taskDir).sort();
      for (var ti = 0; ti < taskFiles.length; ti++) {
        if (!taskFiles[ti].endsWith('.json')) continue;
        var task = safeReadJSON(path.join(taskDir, taskFiles[ti]));
        if (task && (task.owner === memberName || task.assignee === memberName)) {
          memberTasks.push('- Task #' + (task.id || taskFiles[ti]) + ': ' + (task.status || '?') + ' — ' + (task.subject || task.description || ''));
        }
      }
    } catch (e) {}
    if (memberTasks.length) {
      sections.push({ label: 'tasks', priority: 3, text: '【你负责的任务】\n' + memberTasks.join('\n') });
    }
  }

  // --- Section 4: Instructions received (inbox messages TO this member) ---
  var inboxPath = path.join(snapshotDir, 'inbox_' + memberName + '.md');
  if (fs.existsSync(inboxPath)) {
    var inboxRaw = fs.readFileSync(inboxPath, 'utf-8');
    // Filter out noise: idle_notification, shutdown, system JSON
    var inboxLines = inboxRaw.split('\n').filter(function(line) {
      if (!line.trim()) return true; // keep blank lines for structure
      if (line.indexOf('idle_notification') !== -1) return false;
      if (line.indexOf('"type":"shutdown') !== -1) return false;
      if (line.indexOf('"type":"system"') !== -1) return false;
      if (line.indexOf('"type":"teammate_terminated"') !== -1) return false;
      return true;
    });
    var inboxClean = inboxLines.join('\n').trim();
    if (inboxClean.length > 50) {
      sections.push({ label: 'instructions', priority: 4, text: '【收到的指令和消息】\n' + inboxClean });
    }
  }

  // --- Section 5: Work output (messages FROM this member TO lead) ---
  var leadInboxPath = path.join(snapshotDir, 'inbox_team-lead.md');
  if (fs.existsSync(leadInboxPath)) {
    var allToLead = fs.readFileSync(leadInboxPath, 'utf-8');
    var memberSections = [];
    var escapedName = memberName.replace(/[-\/\\^$*+?.()|[\]{}]/g, '\\$&');
    var sectionRegex = new RegExp('### ' + escapedName + ' → team-lead\\n([\\s\\S]*?)(?=\\n### |$)', 'g');
    var match;
    while ((match = sectionRegex.exec(allToLead)) !== null) {
      var secText = match[1].trim();
      // Filter noise
      if (secText.indexOf('idle_notification') !== -1) continue;
      if (secText.indexOf('"type":"shutdown') !== -1) continue;
      if (secText.length < 20) continue;
      memberSections.push(secText);
    }
    if (memberSections.length) {
      sections.push({ label: 'work_output', priority: 5, text: '【你之前发送给 Lead 的工作成果】\n' + memberSections.join('\n---\n') });
    }
  }

  // --- Section 6: Closing instruction ---
  sections.push({ label: 'closing', priority: 99, text: '请基于以上上下文恢复工作状态，继续未完成的任务。如果上下文中有未展示的完整内容，可以自行读取相关文件获取详情。' });

  // Build full text
  var fullText = sections.map(function(s) { return s.text; }).join('\n\n');
  var lineCount = fullText.split('\n').length;

  return {
    rawText: fullText,
    lineCount: lineCount,
    charCount: fullText.length,
    sections: sections,
    memberName: memberName,
    agentType: memberDef ? memberDef.agentType : null,
    model: memberDef ? memberDef.model : null,
    color: memberDef ? memberDef.color : null,
  };
}

/**
 * Analyze context size and determine if compression is needed.
 * @param {string} teamId
 * @param {string} memberName
 * @param {number} threshold - char count threshold (default 12000)
 * @returns {object} { needsCompression, charCount, lineCount, rawText, sections }
 */
function analyzeContextSize(teamId, memberName, threshold) {
  threshold = threshold || 12000;
  var ctx = extractStructuredContext(teamId, memberName);
  if (!ctx) return { error: 'Member or team not found' };

  return {
    needsCompression: ctx.charCount > threshold,
    charCount: ctx.charCount,
    lineCount: ctx.lineCount,
    threshold: threshold,
    memberName: ctx.memberName,
    agentType: ctx.agentType,
    model: ctx.model,
    color: ctx.color,
  };
}

/**
 * Build a recovery prompt from structured context.
 * If truncate=true, takes the first 30% of large sections + adds file path hint.
 * @param {string} teamId
 * @param {string} memberName
 * @param {object} opts - { truncate: bool, compressedSummary: string }
 * @returns {string} Natural language recovery prompt
 */
function buildRecoveryPrompt(teamId, memberName, opts) {
  opts = opts || {};
  var ctx = extractStructuredContext(teamId, memberName);
  if (!ctx) return null;

  // If we have an AI-compressed summary, use it
  if (opts.compressedSummary) {
    var identity = ctx.sections.find(function(s) { return s.label === 'identity'; });
    var closing = ctx.sections.find(function(s) { return s.label === 'closing'; });
    var snapshotDir = getSnapshotDir(teamId);
    var fullContextPath = path.join(snapshotDir, 'inbox_' + memberName + '.md');

    var parts = [];
    if (identity) parts.push(identity.text);
    parts.push('\n【AI 压缩的工作上下文摘要】\n' + opts.compressedSummary);
    if (fs.existsSync(fullContextPath)) {
      parts.push('\n如需查看完整原始上下文，请读取文件: ' + fullContextPath);
    }
    if (closing) parts.push('\n' + closing.text);
    return parts.join('\n');
  }

  // If truncate mode (fallback when AI compression fails)
  if (opts.truncate) {
    var truncated = ctx.sections.map(function(s) {
      if (s.label === 'identity' || s.label === 'closing' || s.label === 'tasks' || s.label === 'original_prompt') {
        return s.text; // Always keep these in full
      }
      // Truncate large sections to first 30%
      var lines = s.text.split('\n');
      if (lines.length > 30) {
        var keepCount = Math.max(10, Math.ceil(lines.length * 0.3));
        var kept = lines.slice(0, keepCount).join('\n');
        var snapshotDir2 = getSnapshotDir(teamId);
        var hintPath = path.join(snapshotDir2, 'inbox_' + memberName + '.md');
        return kept + '\n\n> ⚠️ 上下文已截断（保留前30%）。完整内容请读取: ' + hintPath;
      }
      return s.text;
    });
    return truncated.join('\n\n');
  }

  // Full context (no compression needed)
  return ctx.rawText;
}

/**
 * Save the raw context to a file for reference (original always preserved).
 * @param {string} teamId
 * @param {string} memberName
 * @returns {string} Path to saved file
 */
function saveRawContextFile(teamId, memberName) {
  var ctx = extractStructuredContext(teamId, memberName);
  if (!ctx) return null;
  var snapshotDir = getSnapshotDir(teamId);
  var rawPath = path.join(snapshotDir, '_raw_recovery_' + memberName + '.md');
  fs.writeFileSync(rawPath, ctx.rawText, 'utf-8');
  return rawPath;
}

// ─── Exports (for integration with server.js) ───

module.exports = {
  startPolling,
  stopPolling,
  fullScan,
  discoverTeams,
  generateRecoveryPrompt,
  generateMemberRecoveryContext,
  generateTeamRecoveryContexts,
  prepareMemberReplacement,
  prepareTeamRestart,
  syncSnapshotDirName,
  compressConversation,
  getSnapshotDir,
  loadMeta,
  extractStructuredContext,
  analyzeContextSize,
  buildRecoveryPrompt,
  saveRawContextFile,
  SNAPSHOTS_DIR,
  TEAMS_DIR,
  TASKS_DIR,
};
