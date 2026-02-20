/**
 * Session Manager - Claude Code 会话管理模块
 * 扫描、解析、搜索、上下文提取
 * Compatible with Node 10+
 */
var fs = require('fs');
var path = require('path');

function SessionManager(claudeDir) {
  this.claudeDir = claudeDir;
  this.projectsDir = path.join(claudeDir, 'projects');
  this.historyPath = path.join(claudeDir, 'history.jsonl');
  this.archiveDir = path.join(__dirname, 'session-archives');
  this.index = new Map();

  // === 多层缓存 ===
  // L1: Summary 缓存 (轻量，保留多)
  this.summaryCache = new Map();
  this.SUMMARY_CACHE_MAX = 200;
  // L2: 解析后的 JSONL 对象缓存 (重量，保留少，仅加速单次构建)
  this.parsedCache = new Map();
  this.PARSED_CACHE_MAX = 10;
  this.PARSED_CACHE_MAX_BYTES = 50 * 1024 * 1024; // 50MB 内存上限
  this.parsedCacheBytes = 0;
  // L3: 搜索文本索引 (轻量文本，必须 >= session 总数以避免 LRU 抖动)
  this.textIndexCache = new Map();
  this.TEXT_INDEX_CACHE_MAX = 500;

  // 缓存统计
  this.cacheStats = { summaryHit: 0, summaryMiss: 0, parsedHit: 0, parsedMiss: 0, textHit: 0, textMiss: 0 };
}

/** Read a jsonl file and return parsed objects */
SessionManager.prototype.readJsonl = function(filePath) {
  if (!fs.existsSync(filePath)) return [];
  var raw = fs.readFileSync(filePath, 'utf-8');
  var lines = raw.trim().replace(/\r\n/g, '\n').split('\n');
  var results = [];
  for (var i = 0; i < lines.length; i++) {
    var line = lines[i].trim();
    if (!line) continue;
    try { results.push(JSON.parse(line)); } catch (e) {}
  }
  return results;
};

SessionManager.prototype.initialize = function() {
  this.rebuildIndex();
  this.startWatching();
  console.log('[SessionManager] Initialized: ' + this.index.size + ' sessions indexed');
};

SessionManager.prototype.rebuildIndex = function() {
  this.index.clear();
  // Parse history.jsonl
  if (fs.existsSync(this.historyPath)) {
    var entries = this.readJsonl(this.historyPath);
    for (var i = 0; i < entries.length; i++) {
      var entry = entries[i];
      if (!entry.sessionId) continue;
      var existing = this.index.get(entry.sessionId);
      if (!existing || entry.timestamp > existing.timestamp) {
        var computedKey = this.projectToKey(entry.project);
        // Verify the computed key matches an actual session file;
        // if not, search for the session file in all project dirs
        if (fs.existsSync(this.projectsDir)) {
          var needFallback = !computedKey;
          if (!needFallback) {
            var computedDir = path.join(this.projectsDir, computedKey);
            needFallback = !fs.existsSync(computedDir) || !fs.existsSync(path.join(computedDir, entry.sessionId + '.jsonl'));
          }
          if (needFallback) {
            var found = this._findProjectKeyForSession(entry.sessionId);
            if (found) computedKey = found;
          }
        }
        this.index.set(entry.sessionId, {
          sessionId: entry.sessionId,
          display: entry.display || '',
          project: entry.project || '',
          projectKey: computedKey,
          timestamp: entry.timestamp || 0,
        });
      }
    }
  }
  // Scan projects dir for sessions not in history
  if (fs.existsSync(this.projectsDir)) {
    var projDirs = fs.readdirSync(this.projectsDir);
    for (var p = 0; p < projDirs.length; p++) {
      var fullDir = path.join(this.projectsDir, projDirs[p]);
      try { if (!fs.statSync(fullDir).isDirectory()) continue; } catch (e) { continue; }
      var files = fs.readdirSync(fullDir);
      for (var f = 0; f < files.length; f++) {
        if (!files[f].endsWith('.jsonl')) continue;
        var sessionId = files[f].replace('.jsonl', '');
        if (this.index.has(sessionId)) continue;
        try {
          var stat = fs.statSync(path.join(fullDir, files[f]));
          this.index.set(sessionId, {
            sessionId: sessionId,
            display: '',
            project: this.keyToProject(projDirs[p]),
            projectKey: projDirs[p],
            timestamp: stat.mtimeMs,
          });
        } catch (e) {}
      }
    }
  }
  // Enrich with file stats
  var self = this;
  this.index.forEach(function(meta, sid) {
    var filePath = self.getSessionFilePath(sid, meta.projectKey);
    if (filePath && fs.existsSync(filePath)) {
      try {
        var stat = fs.statSync(filePath);
        meta.fileSize = stat.size;
        meta.mtime = stat.mtimeMs;
      } catch (e) {}
    }
  });
};

SessionManager.prototype.startWatching = function() {
  var self = this;
  if (fs.existsSync(this.historyPath)) {
    try {
      fs.watch(this.historyPath, function() {
        setTimeout(function() { self.rebuildIndex(); }, 500);
      });
    } catch (e) {}
  }
};

SessionManager.prototype.projectToKey = function(project) {
  if (!project) return '';
  // Handle both Unix (/) and Windows (\) path separators
  // Remove : (Windows drive letter colon) to match Claude Code's dir naming
  var key = project.replace(/[\\/]/g, '-').replace(/:/g, '');
  // Ensure leading dash (Claude Code always prefixes dir names with -)
  if (key.charAt(0) !== '-') key = '-' + key;
  return key;
};

SessionManager.prototype.keyToProject = function(key) {
  if (!key) return '';
  // Detect Windows-style key: -C-Users-... (drive letter after leading -)
  if (/^-[A-Za-z]-/.test(key)) {
    // Windows: -C-Users-xxx -> C:\Users\xxx
    // Only the first segment after drive letter uses \, rest keep - as-is
    // since project folder names can contain hyphens.
    // Claude Code encodes path separators as -, so we reconstruct by
    // matching the actual directory on disk when possible.
    var drive = key.charAt(1);
    var rest = key.slice(3); // after -C-
    // Try to resolve by checking if the directory exists on disk
    // Fallback: replace - with \ (best effort)
    return drive + ':\\' + rest.replace(/-/g, '\\');
  }
  // Unix: -home-kaifa -> /home/kaifa
  return key.replace(/^-/, '/').replace(/-/g, '/');
};

/** Find the actual projectKey directory that contains a given session file */
SessionManager.prototype._findProjectKeyForSession = function(sessionId) {
  if (!fs.existsSync(this.projectsDir)) return null;
  try {
    var dirs = fs.readdirSync(this.projectsDir);
    for (var i = 0; i < dirs.length; i++) {
      var p = path.join(this.projectsDir, dirs[i], sessionId + '.jsonl');
      if (fs.existsSync(p)) return dirs[i];
    }
  } catch (e) {}
  return null;
};

SessionManager.prototype.getSessionFilePath = function(sessionId, projectKey) {
  if (projectKey) {
    var direct = path.join(this.projectsDir, projectKey, sessionId + '.jsonl');
    if (fs.existsSync(direct)) return direct;
  }
  // Fallback: scan all project dirs
  if (!fs.existsSync(this.projectsDir)) return null;
  var dirs = fs.readdirSync(this.projectsDir);
  for (var i = 0; i < dirs.length; i++) {
    var p = path.join(this.projectsDir, dirs[i], sessionId + '.jsonl');
    if (fs.existsSync(p)) return p;
  }
  return null;
};

SessionManager.prototype.listSessions = function(opts) {
  opts = opts || {};
  var project = opts.project;
  var sort = opts.sort || 'timestamp';
  var order = opts.order || 'desc';
  var limit = opts.limit || 100;
  var offset = opts.offset || 0;

  var sessions = [];
  this.index.forEach(function(v) { sessions.push(v); });
  if (project) {
    sessions = sessions.filter(function(s) { return s.project === project || s.projectKey === project; });
  }
  sessions.sort(function(a, b) {
    var va = a[sort] || 0, vb = b[sort] || 0;
    return order === 'desc' ? (vb - va) : (va - vb);
  });
  var total = sessions.length;
  sessions = sessions.slice(offset, offset + limit);
  var now = Date.now();
  for (var i = 0; i < sessions.length; i++) {
    sessions[i].isActive = sessions[i].mtime && (now - sessions[i].mtime < 5 * 60 * 1000);
    // If marked active, quick-check if session ended with /exit
    if (sessions[i].isActive) {
      sessions[i].isActive = !this.checkExited(sessions[i].sessionId, sessions[i].projectKey);
    }
    sessions[i].shortId = sessions[i].sessionId.split('-')[0];
  }
  var byProject = {};
  for (var j = 0; j < sessions.length; j++) {
    var key = sessions[j].project || 'unknown';
    if (!byProject[key]) byProject[key] = [];
    byProject[key].push(sessions[j]);
  }
  return { total: total, sessions: sessions, byProject: byProject };
};

SessionManager.prototype.listProjects = function() {
  var projects = {};
  this.index.forEach(function(meta) {
    var key = meta.project || 'unknown';
    if (!projects[key]) projects[key] = { project: key, projectKey: meta.projectKey, count: 0, totalSize: 0, latestTimestamp: 0 };
    projects[key].count++;
    projects[key].totalSize += meta.fileSize || 0;
    if ((meta.mtime || 0) > projects[key].latestTimestamp) projects[key].latestTimestamp = meta.mtime || 0;
  });
  return Object.values(projects).sort(function(a, b) { return b.latestTimestamp - a.latestTimestamp; });
};

SessionManager.prototype.getSessionSummary = function(sessionId) {
  if (this.summaryCache.has(sessionId)) {
    var cached = this.summaryCache.get(sessionId);
    var m = this.index.get(sessionId);
    if (m && cached.mtime === m.mtime) {
      this.cacheStats.summaryHit++;
      return cached.data;
    }
  }
  this.cacheStats.summaryMiss++;
  var meta = this.index.get(sessionId);
  if (!meta) return null;

  var objs = this.getParsed(sessionId);
  if (!objs) return null;
  var userCount = 0, assistantCount = 0, toolUseCount = 0;
  var firstTimestamp = null, lastTimestamp = null;
  var model = '', version = '', slug = '';
  var firstUserMsg = '';

  for (var i = 0; i < objs.length; i++) {
    var obj = objs[i];
    if (obj.type === 'user') {
      userCount++;
      if (!firstUserMsg && !obj.toolUseResult) {
        firstUserMsg = this.extractText(obj).slice(0, 200);
      }
    }
    if (obj.type === 'assistant') {
      assistantCount++;
      var content = obj.message && obj.message.content;
      if (content && Array.isArray(content)) {
        for (var j = 0; j < content.length; j++) {
          if (content[j].type === 'tool_use') toolUseCount++;
        }
      }
    }
    if (obj.version && !version) version = obj.version;
    if (obj.message && obj.message.model && !model) model = obj.message.model;
    if (obj.slug && !slug) slug = obj.slug;
    if (obj.timestamp) {
      if (!firstTimestamp) firstTimestamp = obj.timestamp;
      lastTimestamp = obj.timestamp;
    }
  }

  var data = {
    sessionId: sessionId, userCount: userCount, assistantCount: assistantCount, toolUseCount: toolUseCount,
    totalMessages: userCount + assistantCount,
    firstTimestamp: firstTimestamp, lastTimestamp: lastTimestamp, model: model, version: version, slug: slug,
    firstUserMsg: firstUserMsg || meta.display || '',
    fileSize: meta.fileSize,
    project: meta.project,
  };

  if (this.summaryCache.size >= this.SUMMARY_CACHE_MAX) {
    var oldest = this.summaryCache.keys().next().value;
    this.summaryCache.delete(oldest);
  }
  this.summaryCache.set(sessionId, { mtime: meta.mtime, data: data });
  return data;
};

SessionManager.prototype.getMessages = function(sessionId, opts) {
  opts = opts || {};
  var offset = opts.offset || 0;
  var limit = opts.limit || 50;
  var types = opts.types || ['user', 'assistant'];

  var meta = this.index.get(sessionId);
  if (!meta) return null;

  var objs = this.getParsed(sessionId);
  if (!objs) return null;
  var messages = [];
  var total = 0;

  for (var i = 0; i < objs.length; i++) {
    var obj = objs[i];
    if (types.indexOf(obj.type) === -1) continue;
    total++;
    if (total <= offset) continue;
    if (messages.length >= limit) continue;
    messages.push({
      lineNum: i,
      type: obj.type,
      uuid: obj.uuid,
      parentUuid: obj.parentUuid,
      timestamp: obj.timestamp,
      isSidechain: obj.isSidechain || false,
      model: obj.message && obj.message.model,
      text: this.extractText(obj),
      toolCalls: this.extractToolCalls(obj),
      usage: obj.message && obj.message.usage,
    });
  }
  return { sessionId: sessionId, total: total, offset: offset, limit: limit, messages: messages };
};

SessionManager.prototype.search = function(query, opts) {
  opts = opts || {};
  if (!query || !query.trim()) return [];
  var keywords = query.toLowerCase().split(/\s+/);
  var types = opts.types || ['user', 'assistant'];
  var limit = opts.limit || 30;
  var results = [];

  var candidates = [];
  this.index.forEach(function(v) { candidates.push(v); });
  if (opts.project) {
    var proj = opts.project;
    candidates = candidates.filter(function(s) { return s.project === proj; });
  }
  candidates.sort(function(a, b) { return (b.mtime || 0) - (a.mtime || 0); });

  for (var c = 0; c < candidates.length; c++) {
    if (results.length >= limit) break;
    var meta = candidates[c];

    // 先用 fullTextLower 快速判断是否有匹配，避免逐条遍历
    var textIdx = this.getTextIndex(meta.sessionId);
    if (!textIdx) continue;

    // 快速预检：全文是否包含所有关键词
    var quickMatch = true;
    for (var qk = 0; qk < keywords.length; qk++) {
      if (textIdx.fullTextLower.indexOf(keywords[qk]) === -1) { quickMatch = false; break; }
    }
    if (!quickMatch) continue;

    // 逐条精确匹配
    var matches = [];
    var entries = textIdx.entries;
    for (var i = 0; i < entries.length; i++) {
      var entry = entries[i];
      if (types.indexOf(entry.type) === -1) continue;
      var lower = entry.text.toLowerCase();
      var allMatch = true;
      for (var k = 0; k < keywords.length; k++) {
        if (lower.indexOf(keywords[k]) === -1) { allMatch = false; break; }
      }
      if (allMatch) {
        var idx = lower.indexOf(keywords[0]);
        matches.push({
          uuid: entry.uuid,
          type: entry.type,
          timestamp: entry.timestamp,
          snippet: entry.text.slice(Math.max(0, idx - 80), idx + keywords[0].length + 80),
          lineNum: entry.idx,
        });
        if (matches.length >= 5) break;
      }
    }
    if (matches.length > 0) {
      results.push({
        sessionId: meta.sessionId,
        project: meta.project,
        display: meta.display,
        timestamp: meta.timestamp,
        matches: matches,
      });
    }
  }
  return results;
};

SessionManager.prototype.extractContext = function(sessionId, opts) {
  opts = opts || {};
  var meta = this.index.get(sessionId);
  if (!meta) return null;

  var objs = this.getParsed(sessionId);
  if (!objs) return null;
  var allMessages = objs.filter(function(o) {
    return ['user', 'assistant', 'system'].indexOf(o.type) !== -1;
  });
  var mainChain = allMessages.filter(function(m) { return !m.isSidechain; });

  // 1. Objective
  var firstUser = mainChain.find(function(m) { return m.type === 'user' && !m.toolUseResult; });
  var objective = firstUser ? this.extractText(firstUser).slice(0, 600) : '';

  // 2. Modified files
  var modifiedFiles = {};
  var self = this;
  for (var i = 0; i < mainChain.length; i++) {
    var msg = mainChain[i];
    if (msg.type !== 'assistant') continue;
    var content = msg.message && msg.message.content;
    if (!Array.isArray(content)) continue;
    for (var j = 0; j < content.length; j++) {
      var block = content[j];
      if (!block || block.type !== 'tool_use') continue;
      var input = block.input || {};
      if (['Write', 'Edit', 'MultiEdit'].indexOf(block.name) !== -1) {
        var f = input.file_path || input.filePath || input.path || '';
        if (f) modifiedFiles[f] = true;
      }
    }
  }

  // 3. Key decisions
  var keyDecisions = [];
  for (var d = 0; d < mainChain.length; d++) {
    if (mainChain[d].type !== 'assistant') continue;
    var text = this.extractText(mainChain[d]);
    if (/(?:决定|方案|选择|approach|decided|strategy|plan|总结|结论)/i.test(text)) {
      var paragraphs = text.split('\n\n');
      for (var pp = 0; pp < paragraphs.length; pp++) {
        if (/(?:决定|方案|选择|approach|decided|strategy|结论)/i.test(paragraphs[pp]) && paragraphs[pp].length > 30) {
          keyDecisions.push(paragraphs[pp].slice(0, 300));
          break;
        }
      }
    }
    if (keyDecisions.length >= 5) break;
  }

  // 4. Last error
  var lastError = null;
  var lastMsgs = mainChain.slice(-10).reverse();
  for (var e = 0; e < lastMsgs.length; e++) {
    var errText = this.extractText(lastMsgs[e]);
    if (errText && /(?:Error|error|failed|FAILED|崩溃|报错|异常|500|timeout)/i.test(errText)) {
      lastError = errText.slice(0, 400);
      break;
    }
  }

  // 5. Recent exchanges
  var recentExchanges = [];
  var lastN = mainChain.slice(-10);
  for (var r = 0; r < lastN.length; r++) {
    if (lastN[r].type === 'user' && !lastN[r].toolUseResult) {
      recentExchanges.push({ role: 'user', text: this.extractText(lastN[r]).slice(0, 400) });
    } else if (lastN[r].type === 'assistant') {
      recentExchanges.push({ role: 'assistant', text: this.extractText(lastN[r]).slice(0, 400) });
    }
  }

  // 6. Pending
  var pendingTasks = [];
  if (mainChain.length > 0 && mainChain[mainChain.length - 1].type === 'user') {
    pendingTasks.push('会话在用户消息后中断，未收到回复');
  }

  var fileList = Object.keys(modifiedFiles);

  // Build resume prompt
  var sections = [];
  sections.push('## 会话恢复上下文\n');
  sections.push('原会话 ID: ' + sessionId);
  sections.push('项目路径: ' + meta.project + '\n');
  if (objective) { sections.push('### 原始目标'); sections.push(objective + '\n'); }
  if (fileList.length > 0) {
    sections.push('### 涉及的文件');
    for (var fi = 0; fi < Math.min(fileList.length, 20); fi++) sections.push('- ' + fileList[fi]);
    sections.push('');
  }
  if (keyDecisions.length > 0) {
    sections.push('### 关键决策');
    for (var ki = 0; ki < keyDecisions.length; ki++) sections.push((ki + 1) + '. ' + keyDecisions[ki]);
    sections.push('');
  }
  if (recentExchanges.length > 0) {
    sections.push('### 最近对话');
    for (var ri = 0; ri < recentExchanges.length; ri++) {
      var ex = recentExchanges[ri];
      sections.push('[' + (ex.role === 'user' ? '用户' : '助手') + ']: ' + ex.text);
    }
    sections.push('');
  }
  if (lastError) { sections.push('### 最后错误'); sections.push(lastError + '\n'); }
  if (pendingTasks.length > 0) {
    sections.push('### 待完成');
    for (var ti = 0; ti < pendingTasks.length; ti++) sections.push('- ' + pendingTasks[ti]);
    sections.push('');
  }
  sections.push('---');
  sections.push('请基于以上上下文继续工作。如需查看完整历史对话，请阅读存档文件。');

  return {
    sessionId: sessionId,
    project: meta.project,
    objective: objective,
    modifiedFiles: fileList,
    keyDecisions: keyDecisions,
    recentExchanges: recentExchanges,
    lastError: lastError,
    pendingTasks: pendingTasks,
    resumePrompt: sections.join('\n'),
    stats: {
      totalMessages: mainChain.length,
      userMessages: mainChain.filter(function(m) { return m.type === 'user'; }).length,
      assistantMessages: mainChain.filter(function(m) { return m.type === 'assistant'; }).length,
      filesModified: fileList.length,
    },
  };
};

SessionManager.prototype.generateArchive = function(sessionId) {
  var meta = this.index.get(sessionId);
  if (!meta) return null;

  var projArchiveDir = path.join(this.archiveDir, meta.projectKey);
  if (!fs.existsSync(projArchiveDir)) fs.mkdirSync(projArchiveDir, { recursive: true });
  var archivePath = path.join(projArchiveDir, sessionId + '.md');

  var objs = this.getParsed(sessionId);
  if (!objs) return null;
  var mainChain = objs.filter(function(o) {
    return ['user', 'assistant'].indexOf(o.type) !== -1 && !o.isSidechain;
  });

  var sections = [];
  sections.push('# 会话存档: ' + sessionId.slice(0, 8));
  sections.push('- 项目: ' + meta.project);
  sections.push('- 会话 ID: ' + sessionId);
  sections.push('- 消息数: ' + mainChain.length);
  if (mainChain.length > 0) {
    sections.push('- 开始时间: ' + (mainChain[0].timestamp || 'unknown'));
    sections.push('- 结束时间: ' + (mainChain[mainChain.length - 1].timestamp || 'unknown'));
  }
  sections.push('');
  sections.push('---\n');

  var phaseNum = 0;
  var currentPhase = [];
  var self = this;

  function flushPhase() {
    if (currentPhase.length === 0) return;
    phaseNum++;
    sections.push('## 阶段 ' + phaseNum + '\n');
    for (var i = 0; i < currentPhase.length; i++) {
      var msg = currentPhase[i];
      if (msg.type === 'user' && !msg.toolUseResult) {
        var text = self.extractText(msg);
        if (text.trim()) { sections.push('### 👤 用户'); sections.push(text.slice(0, 2000)); sections.push(''); }
      } else if (msg.type === 'assistant') {
        var atext = self.extractText(msg);
        var tools = self.extractToolCalls(msg);
        if (atext.trim()) { sections.push('### 🤖 助手'); sections.push(atext.slice(0, 3000)); sections.push(''); }
        if (tools.length > 0) {
          sections.push('**工具调用:**');
          for (var t = 0; t < tools.length; t++) {
            sections.push('- `' + tools[t].name + '`' + (tools[t].file ? ': ' + tools[t].file : ''));
          }
          sections.push('');
        }
      }
    }
    currentPhase = [];
  }

  for (var i = 0; i < mainChain.length; i++) {
    if (mainChain[i].type === 'user' && !mainChain[i].toolUseResult && currentPhase.length > 0) flushPhase();
    currentPhase.push(mainChain[i]);
  }
  flushPhase();

  var content = sections.join('\n');
  fs.writeFileSync(archivePath, content, 'utf-8');
  return { archivePath: archivePath, size: content.length, phases: phaseNum };
};

/**
 * Refresh a single session's file metadata (mtime, fileSize) from disk.
 * This ensures caches are invalidated when the JSONL file has been updated
 * since the last rebuildIndex. Call before recovery to guarantee fresh data.
 */
SessionManager.prototype.refreshSessionMeta = function(sessionId) {
  var meta = this.index.get(sessionId);
  if (!meta) return;
  var filePath = this.getSessionFilePath(sessionId, meta.projectKey);
  if (!filePath || !fs.existsSync(filePath)) return;
  try {
    var stat = fs.statSync(filePath);
    meta.fileSize = stat.size;
    meta.mtime = stat.mtimeMs;
  } catch (e) {}
};

/**
 * Evict all caches for a specific session so next access reads from disk.
 */
SessionManager.prototype.evictSessionCache = function(sessionId) {
  if (this.parsedCache.has(sessionId)) {
    var entry = this.parsedCache.get(sessionId);
    this.parsedCacheBytes -= entry.approxBytes || 0;
    this.parsedCache.delete(sessionId);
  }
  this.summaryCache.delete(sessionId);
  this.textIndexCache.delete(sessionId);
};

SessionManager.prototype.generateRecoveryCommand = function(sessionId) {
  // Force fresh read: refresh file stat + evict caches to guarantee latest data
  this.refreshSessionMeta(sessionId);
  this.evictSessionCache(sessionId);

  var archive = this.generateArchive(sessionId);
  if (!archive) return null;
  var context = this.extractContext(sessionId);
  if (!context) return null;
  var meta = this.index.get(sessionId);

  var fullPrompt = context.resumePrompt +
    '\n\n完整历史对话存档: ' + archive.archivePath + '\n如需查看详细上下文，请读取该文件。';

  return {
    sessionId: sessionId,
    project: meta.project,
    archivePath: archive.archivePath,
    archiveSize: archive.size,
    archivePhases: archive.phases,
    resumePrompt: fullPrompt,
    command: 'cd ' + meta.project + ' && claude',
    resumeCommand: 'claude --resume ' + sessionId,
    stats: context.stats,
  };
};

/** Quick check if session ended with /exit by reading last 2KB of file */
SessionManager.prototype.checkExited = function(sessionId, projectKey) {
  try {
    var filePath = this.getSessionFilePath(sessionId, projectKey);
    if (!filePath) return false;
    var stat = fs.statSync(filePath);
    var readSize = Math.min(stat.size, 2048);
    var fd = fs.openSync(filePath, 'r');
    var buf = Buffer.alloc(readSize);
    fs.readSync(fd, buf, 0, readSize, stat.size - readSize);
    fs.closeSync(fd);
    var tail = buf.toString('utf8');
    return tail.indexOf('/exit') !== -1 || tail.indexOf('command-name>/exit') !== -1;
  } catch (e) { return false; }
};

SessionManager.prototype.getActiveSessions = function() {
  var active = [];
  var now = Date.now();
  var self = this;
  this.index.forEach(function(meta, sid) {
    if (meta.mtime && (now - meta.mtime) < 5 * 60 * 1000) {
      if (self.checkExited(sid, meta.projectKey)) return;
      active.push({
        sessionId: sid,
        project: meta.project,
        display: meta.display,
        lastWriteTime: new Date(meta.mtime).toISOString(),
        idleSeconds: Math.floor((now - meta.mtime) / 1000),
      });
    }
  });
  return active;
};

SessionManager.prototype.getStats = function() {
  var totalSize = 0;
  var byProject = {};
  this.index.forEach(function(meta) {
    totalSize += meta.fileSize || 0;
    var key = meta.project || 'unknown';
    if (!byProject[key]) byProject[key] = { count: 0, size: 0 };
    byProject[key].count++;
    byProject[key].size += meta.fileSize || 0;
  });
  return {
    totalSessions: this.index.size,
    totalSize: totalSize,
    totalSizeHuman: this.humanSize(totalSize),
    byProject: byProject,
  };
};

// ========== Helpers ==========

SessionManager.prototype.extractText = function(obj) {
  if (!obj) return '';
  if (obj.toolUseResult) return '';
  var content = obj.message && obj.message.content;
  if (!content) return '';
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .filter(function(c) { return typeof c === 'string' || c.type === 'text'; })
      .map(function(c) { return typeof c === 'string' ? c : (c.text || ''); })
      .join('\n');
  }
  return '';
};

SessionManager.prototype.extractToolCalls = function(obj) {
  if (!obj || obj.type !== 'assistant') return [];
  var content = obj.message && obj.message.content;
  if (!Array.isArray(content)) return [];
  var tools = [];
  for (var i = 0; i < content.length; i++) {
    var block = content[i];
    if (block && block.type === 'tool_use') {
      var input = block.input || {};
      tools.push({
        name: block.name,
        id: block.id,
        file: input.file_path || input.filePath || input.path || '',
        command: input.command ? input.command.slice(0, 100) : '',
      });
    }
  }
  return tools;
};

SessionManager.prototype.humanSize = function(bytes) {
  if (bytes < 1024) return bytes + 'B';
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + 'KB';
  return (bytes / (1024 * 1024)).toFixed(1) + 'MB';
};

// ========== 缓存层 ==========

/** L2: 带缓存的 JSONL 解析，基于 mtime 失效 */
SessionManager.prototype.getParsed = function(sessionId) {
  var meta = this.index.get(sessionId);
  if (!meta) return null;
  var filePath = this.getSessionFilePath(sessionId, meta.projectKey);
  if (!filePath || !fs.existsSync(filePath)) return null;

  var cached = this.parsedCache.get(sessionId);
  if (cached && cached.mtime === meta.mtime) {
    this.cacheStats.parsedHit++;
    // LRU: 移到末尾
    this.parsedCache.delete(sessionId);
    this.parsedCache.set(sessionId, cached);
    return cached.data;
  }

  this.cacheStats.parsedMiss++;
  var data = this.readJsonl(filePath);
  var approxBytes = meta.fileSize || 0;

  // 淘汰直到有空间
  while (this.parsedCache.size >= this.PARSED_CACHE_MAX ||
         this.parsedCacheBytes + approxBytes > this.PARSED_CACHE_MAX_BYTES) {
    if (this.parsedCache.size === 0) break;
    var oldest = this.parsedCache.keys().next().value;
    var oldEntry = this.parsedCache.get(oldest);
    this.parsedCacheBytes -= oldEntry.approxBytes || 0;
    this.parsedCache.delete(oldest);
  }

  this.parsedCache.set(sessionId, { mtime: meta.mtime, data: data, approxBytes: approxBytes });
  this.parsedCacheBytes += approxBytes;
  return data;
};

/** L3: 搜索文本索引 — 预提取所有 user/assistant 文本 */
SessionManager.prototype.getTextIndex = function(sessionId) {
  var meta = this.index.get(sessionId);
  if (!meta) return null;

  var cached = this.textIndexCache.get(sessionId);
  if (cached && cached.mtime === meta.mtime) {
    this.cacheStats.textHit++;
    return cached;
  }

  this.cacheStats.textMiss++;
  var objs = this.getParsed(sessionId);
  if (!objs) return null;

  var entries = [];
  var fullText = [];
  for (var i = 0; i < objs.length; i++) {
    var obj = objs[i];
    if (obj.type !== 'user' && obj.type !== 'assistant') continue;
    var text = this.extractText(obj);
    if (!text) continue;
    entries.push({ idx: i, type: obj.type, uuid: obj.uuid, timestamp: obj.timestamp, text: text });
    fullText.push(text.toLowerCase());
  }

  var result = {
    mtime: meta.mtime,
    entries: entries,
    fullTextLower: fullText.join('\n===SPLIT===\n'),
  };

  // LRU 淘汰
  if (this.textIndexCache.size >= this.TEXT_INDEX_CACHE_MAX) {
    var oldest = this.textIndexCache.keys().next().value;
    this.textIndexCache.delete(oldest);
  }
  this.textIndexCache.set(sessionId, result);
  return result;
};

/** 获取缓存统计 */
SessionManager.prototype.getCacheStats = function() {
  return {
    summary: { size: this.summaryCache.size, max: this.SUMMARY_CACHE_MAX, hit: this.cacheStats.summaryHit, miss: this.cacheStats.summaryMiss },
    parsed: { size: this.parsedCache.size, max: this.PARSED_CACHE_MAX, memBytes: this.parsedCacheBytes, memHuman: this.humanSize(this.parsedCacheBytes), hit: this.cacheStats.parsedHit, miss: this.cacheStats.parsedMiss },
    textIndex: { size: this.textIndexCache.size, max: this.TEXT_INDEX_CACHE_MAX, hit: this.cacheStats.textHit, miss: this.cacheStats.textMiss },
  };
};

/** 手动清除所有缓存 */
SessionManager.prototype.clearCache = function() {
  this.summaryCache.clear();
  this.parsedCache.clear();
  this.parsedCacheBytes = 0;
  this.textIndexCache.clear();
  this.cacheStats = { summaryHit: 0, summaryMiss: 0, parsedHit: 0, parsedMiss: 0, textHit: 0, textMiss: 0 };
};

module.exports = SessionManager;
