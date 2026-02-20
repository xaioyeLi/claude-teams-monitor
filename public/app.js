const C = { red:'#da3633', blue:'#388bfd', green:'#3fb950', yellow:'#d29922', purple:'#a371f7', orange:'#f0883e', pink:'#db61a2', cyan:'#39d2c0' };
const C_LIGHT = { red:'#dc2626', blue:'#2563eb', green:'#16a34a', yellow:'#ca8a04', purple:'#7c3aed', orange:'#e07020', pink:'#db2777', cyan:'#0891b2' };
function cc(key){ return document.documentElement.getAttribute('data-theme')==='light' ? (C_LIGHT[key]||C[key]) : C[key]; }
function isLight(){ return document.documentElement.getAttribute('data-theme')==='light'; }
// Theme-aware CSS variable shortcuts for inline styles
const TV = {
  text: ()=> isLight()?'#1a1a2e':'#d4d4d4',
  textPri: ()=> isLight()?'#1a1a2e':'#e0e0e0',
  muted: ()=> isLight()?'#666':'#888',
  dim: ()=> isLight()?'#888':'#aaa',
  faint: ()=> isLight()?'#aaa':'#555',
  err: ()=> isLight()?'#dc2626':'#ff4444',
  errBg: ()=> isLight()?'#fef2f2':'#2a0f0f',
  ok: ()=> isLight()?'#16a34a':'#3fb950',
  okBg: ()=> isLight()?'#f0fdf4':'#0f2a0f',
  warn: ()=> isLight()?'#ca8a04':'#d29922',
  warnBg: ()=> isLight()?'#fefce8':'#2a2a0f',
  info: ()=> isLight()?'#2563eb':'#388bfd',
  infoBg: ()=> isLight()?'#eff6ff':'#0f1a2a',
  bg: ()=> isLight()?'#ffffff':'#16162a',
  cardBg: ()=> isLight()?'#ffffff':'#1e1e36',
  panelBg: ()=> isLight()?'#f8f8fc':'#1a1a30',
  border: ()=> isLight()?'#e2e8f0':'#3a3a5a',
};
const HEALTH_TIPS = {
  running: '运行中：Team 进程正在活跃执行任务',
  idle: '空闲：Team 进程在运行但当前没有活跃任务，等待新指令',
  stopped: '已停止：Team 进程未启动，无法发送消息'
};
let teams=[], currentTeam=null, currentMember=null, currentView='member', renameId=null;
let teamTimelines={}, teamDetails={}, teamTasks={}, teamHealth={};
let gridMode=false, gridPanels=[];
let gridLayoutMode='auto', closedPanels=[], panelPositions={}, dragState=null, resizeState=null;
// Per-team grid state memory
let teamGridStates = {};
// Sidebar collapsed state
let sidebarCollapsed = false;
// Fullscreen state
let fullscreen = false;
// Focused panel for keyboard shortcuts
let focusedPanel = null;
// Archive & search state
let showArchived = false;
let archivedTeams = [];
let batchMode = false;
let batchSelected = new Set();
let searchMode = 'name';
let searchTimer = null;
let deleteTargetId = null;

const PANEL_COLORS_DARK = [
  { bg:'#1a0a0a', border:'#ff4444', title:'#ff6666', headerBg:'#2a0f0f' },
  { bg:'#0a1a0a', border:'#44cc44', title:'#66ee66', headerBg:'#0f2a0f' },
  { bg:'#0a0a1a', border:'#4488ff', title:'#66aaff', headerBg:'#0f0f2a' },
  { bg:'#1a1a0a', border:'#ffaa00', title:'#ffcc44', headerBg:'#2a2a0f' },
  { bg:'#1a0a1a', border:'#cc44ff', title:'#dd77ff', headerBg:'#2a0f2a' },
  { bg:'#0a1a1a', border:'#00cccc', title:'#44eeee', headerBg:'#0f2a2a' },
  { bg:'#1a0f0a', border:'#ff6688', title:'#ff88aa', headerBg:'#2a1a0f' },
  { bg:'#0f1a0f', border:'#88cc00', title:'#aaee44', headerBg:'#1a2a1a' },
];
const PANEL_COLORS_LIGHT = [
  { bg:'#fff5f5', border:'#e53e3e', title:'#c53030', headerBg:'#fed7d7' },
  { bg:'#f0fff4', border:'#38a169', title:'#276749', headerBg:'#c6f6d5' },
  { bg:'#ebf8ff', border:'#3182ce', title:'#2b6cb0', headerBg:'#bee3f8' },
  { bg:'#fffff0', border:'#d69e2e', title:'#b7791f', headerBg:'#fefcbf' },
  { bg:'#faf5ff', border:'#805ad5', title:'#6b46c1', headerBg:'#e9d8fd' },
  { bg:'#e6fffa', border:'#319795', title:'#285e61', headerBg:'#b2f5ea' },
  { bg:'#fff5f7', border:'#d53f8c', title:'#b83280', headerBg:'#fed7e2' },
  { bg:'#f0fff4', border:'#68d391', title:'#38a169', headerBg:'#c6f6d5' },
];
function getPanelColors(){ return document.documentElement.getAttribute('data-theme')==='light' ? PANEL_COLORS_LIGHT : PANEL_COLORS_DARK; }
// Keep backward compat reference
let PANEL_COLORS = PANEL_COLORS_DARK;

// ========== SSE ==========
let evtSource = null;
let sseReconnectTimer = null;
function connectSSE() {
  if (evtSource) evtSource.close();
  if (sseReconnectTimer) { clearTimeout(sseReconnectTimer); sseReconnectTimer = null; }
  evtSource = new EventSource('/api/events');
  evtSource.onopen = () => {
    document.getElementById('sseDot').className='sse-indicator on';
    if (sseReconnectTimer) { clearTimeout(sseReconnectTimer); sseReconnectTimer = null; }
  };
  evtSource.onerror = () => {
    document.getElementById('sseDot').className='sse-indicator off';
    // Auto-reconnect after 3 seconds
    if (!sseReconnectTimer) {
      sseReconnectTimer = setTimeout(() => { sseReconnectTimer = null; connectSSE(); }, 3000);
    }
  };
  evtSource.onmessage = (e) => { try { handleSSE(JSON.parse(e.data)); } catch(err) {} };
}
function handleSSE(data) {
  if (data.type === 'connected') return;
  if (data.type === 'teams_changed') { refreshTeams(); refreshArchivedCount(); }
  if ((data.type === 'inbox_changed' || data.type === 'message_sent') && data.teamId) {
    delete teamTimelines[data.teamId];
    delete teamHealth[data.teamId];
    if (currentTeam?.id === data.teamId) {
      loadTeamData(data.teamId).then(() => {
        if (!gridMode) { renderMessages(); updateInputBar(); }
        if (gridMode) refreshGridPanels();
        showToast('📨 新消息');
      });
    }
    refreshTeams();
  }
  if (data.type === 'tasks_changed') {
    if (currentTeam) {
      delete teamTasks[currentTeam.id];
      loadTeamData(currentTeam.id).then(() => { if (currentView==='tasks') showTasks(); });
    }
  }
}

// ========== Health ==========
async function checkTeamHealth(id) {
  try { const r = await fetch('/api/teams/'+id+'/health'); teamHealth[id] = await r.json(); }
  catch(e) { teamHealth[id] = { alive: false, status: 'stopped' }; }
  return teamHealth[id];
}
async function checkAllHealth() { await Promise.all(teams.map(t => checkTeamHealth(t.id))); }
function getHealth(id) { return teamHealth[id] || { alive: false, status: 'stopped' }; }

// ========== Init ==========
async function init() {
  await refreshTeams();
  await refreshArchivedCount();
  await checkAllHealth();
  renderTeams();
  connectSSE();
  setInterval(async () => { await checkAllHealth(); renderTeams(); updateInputBar(); }, 30000);
}

async function refreshTeams() {
  const r = await fetch('/api/teams' + (showArchived ? '?archived=true' : ''));
  teams = await r.json();
  document.getElementById('teamCount').textContent = teams.length;
  renderTeams();
}

async function refreshArchivedCount() {
  try {
    const r = await fetch('/api/teams?archived=true');
    archivedTeams = await r.json();
    document.getElementById('archivedCount').textContent = archivedTeams.length;
    // Also update active count
    if (!showArchived) {
      document.getElementById('activeCount').textContent = teams.length;
    } else {
      const r2 = await fetch('/api/teams');
      const active = await r2.json();
      document.getElementById('activeCount').textContent = active.length;
    }
  } catch (e) {}
}

// ========== Render Teams ==========
function renderTeams() {
  const el = document.getElementById('teamsList');
  el.innerHTML = teams.map(t => {
    const name = t.customName || t.name;
    const bgColor = C[t.members?.[0]?.color] || '#3a3a5a';
    const initials = name.slice(0,2).toUpperCase();
    const h = getHealth(t.id);
    const hStatus = h.status || 'stopped';
    const hText = hStatus==='running'?'运行中':hStatus==='idle'?'空闲':'已停止';
    const tip = HEALTH_TIPS[hStatus] || '';
    const batchCheck = batchMode
      ? '<div class="batch-check '+(batchSelected.has(t.id)?'checked':'')+'" onclick="event.stopPropagation();toggleBatchSelect(\''+t.id+'\')">'+
        (batchSelected.has(t.id)?'✓':'')+'</div>'
      : '';
    return '<div class="team-item '+(currentTeam?.id===t.id?'active':'')+'" onclick="'+(batchMode?'toggleBatchSelect(\''+t.id+'\')':'selectTeam(\''+t.id+'\')')+'" oncontextmenu="event.preventDefault();showTeamContextMenu(event,\''+t.id+'\')">' +
      batchCheck +
      '<div class="team-icon" style="background:'+bgColor+'55;color:'+bgColor+'">'+initials+'<span class="health-dot '+hStatus+'"></span></div>' +
      '<div class="team-info"><div class="team-name">'+(t.customName?'<span class="custom">'+esc(t.customName)+'</span>':esc(t.name))+'</div>' +
      '<div class="team-meta"><span>👥 '+t.memberCount+'</span><span>💬 '+(t.msgCount||0)+'</span></div>' +
      '<div class="team-id-label" title="Team ID: '+esc(t.id)+'" onclick="event.stopPropagation();copyText(\''+esc(t.id)+'\')">ID: '+esc(t.id.length>20?t.id.slice(0,18)+'…':t.id)+'</div></div>' +
      '<span class="health-label '+hStatus+'" title="'+tip+'">'+hText+'</span></div>';
  }).join('');
  // Update batch bar
  if (batchMode) {
    document.getElementById('batchSelectedCount').textContent = batchSelected.size;
  }
}

// ========== Load Team Data ==========
async function loadTeamData(id) {
  const promises = [];
  if (!teamDetails[id]) promises.push(fetch('/api/teams/'+id).then(r=>r.json()).then(d=>{teamDetails[id]=d;}));
  if (!teamTimelines[id]) promises.push(fetch('/api/teams/'+id+'/timeline').then(r=>r.json()).then(d=>{teamTimelines[id]=d;}));
  if (!teamTasks[id]) promises.push(fetch('/api/teams/'+id+'/tasks').then(r=>r.json()).then(d=>{teamTasks[id]=d;}));
  if (!teamHealth[id]) promises.push(checkTeamHealth(id));
  await Promise.all(promises);
}

// ========== Save/Restore grid state per team ==========
function saveGridState() {
  if (!currentTeam) return;
  teamGridStates[currentTeam.id] = {
    gridMode, gridPanels: [...gridPanels], closedPanels: [...closedPanels],
    gridLayoutMode, panelPositions: JSON.parse(JSON.stringify(panelPositions))
  };
}
function restoreGridState(id) {
  const s = teamGridStates[id];
  if (s) {
    gridPanels = [...s.gridPanels]; closedPanels = [...s.closedPanels];
    gridLayoutMode = s.gridLayoutMode; panelPositions = JSON.parse(JSON.stringify(s.panelPositions));
    if (s.gridMode && !gridMode) toggleGridMode();
    else if (!s.gridMode && gridMode) toggleGridMode();
    if (gridMode) { setGridLayout(gridLayoutMode); refreshGridPanels(); }
  } else {
    if (gridMode) toggleGridMode(); // reset to single view
  }
}

async function selectTeam(id) {
  // Save current team grid state
  saveGridState();
  currentTeam = teams.find(t=>t.id===id);
  currentMember = null;
  renderTeams();
  await loadTeamData(id);
  renderMembers();
  // Restore grid state for this team
  restoreGridState(id);

  const detail = teamDetails[id];
  if (!gridMode) {
    const lead = detail?.members?.find(m=>m.name==='team-lead');
    if (lead) selectMember('team-lead');
    else if (detail?.members?.length) selectMember(detail.members[0].name);
    else showAllMessages();
  }
  document.getElementById('msgInputBar').style.display = gridMode ? 'none' : 'flex';
  updateInputBar();
}

// ========== Render Members ==========
function renderMembers() {
  const el = document.getElementById('membersList');
  if (!currentTeam) { el.innerHTML=''; return; }
  const detail = teamDetails[currentTeam.id];
  if (!detail?.members) { el.innerHTML=''; return; }
  const timeline = teamTimelines[currentTeam.id]||[];
  el.innerHTML = detail.members.map(m => {
    const color = C[m.color]||'#6e7681';
    const initials = m.name.slice(0,2).toUpperCase();
    const roleBadge = getRoleBadge(m);
    const inCount = timeline.filter(x=>x.recipient===m.name).length;
    const outCount = timeline.filter(x=>x.from===m.name).length;
    const inactive = m.isActive === false;
    const isLead = m.name==='team-lead'||m.agentType==='team-lead';
    const teamAlive = getHealth(currentTeam.id).alive;
    return '<div class="member-item '+(currentMember===m.name?'active':'')+'" onclick="selectMember(\''+esc(m.name)+'\')" style="'+(inactive?'opacity:0.35;filter:grayscale(1);pointer-events:auto':'')+'">'+
      '<div class="member-avatar" style="background:'+(inactive?TV.dim():color)+'">'+initials+'</div>'+
      '<div class="member-info"><div class="member-name" style="'+(inactive?'text-decoration:line-through;color:'+TV.dim():'')+'">'+esc(m.name)+roleBadge+
      (inactive?'<span style="color:'+TV.err()+';font-size:10px;margin-left:4px;text-decoration:none;display:inline-block">⛔ 已替换</span>':'')+
      '</div>'+
      '<div class="member-role">'+esc(m.agentType||'')+' · ↓'+inCount+' ↑'+outCount+'</div>'+
      '<div class="member-actions" style="margin-top:3px">'+
      (isLead && !inactive && teamAlive ? '<button class="btn" style="font-size:10px;padding:1px 6px;background:'+TV.warn()+'22;border-color:'+TV.warn()+';color:'+TV.warn()+'" onclick="event.stopPropagation();openRecoverModal(\''+esc(m.name)+'\')">🔄 恢复Lead</button>' : '')+
      (!isLead && !inactive && teamAlive ? '<button class="btn" style="font-size:10px;padding:1px 6px;background:'+TV.ok()+'22;border-color:'+TV.ok()+';color:'+TV.ok()+'" onclick="event.stopPropagation();recoverMemberViaLead(\''+esc(m.name)+'\')">🔄 恢复</button>' : '')+
      (!isLead && !inactive && teamAlive ? '<button class="btn" style="font-size:10px;padding:1px 6px;background:'+TV.err()+'22;border-color:'+TV.err()+'" onclick="event.stopPropagation();openReplaceModal(\''+esc(m.name)+'\')">🔁 替换</button>' : '')+
      '<button class="btn" style="font-size:10px;padding:1px 6px" onclick="event.stopPropagation();previewRecovery(\''+esc(m.name)+'\')">📋 上下文</button>'+
      '</div></div></div>';
  }).join('');
}
function getRoleBadge(m) {
  if (m.name==='team-lead'||m.agentType==='team-lead') return ' <span class="member-role-badge badge-lead">Lead</span>';
  if (m.agentType?.includes('review')||m.agentType?.includes('checker')) return ' <span class="member-role-badge badge-review">Review</span>';
  if (m.agentType?.includes('architect')||m.agentType?.includes('design')) return ' <span class="member-role-badge badge-plan">Plan</span>';
  return ' <span class="member-role-badge badge-explore">Agent</span>';
}

// ========== Select Member ==========
function selectMember(name) {
  currentMember = name; currentView = 'member';
  renderMembers(); renderMessages(); updateInputBar();
}
function showAllMessages() {
  currentMember = '__all__'; currentView = 'all';
  renderMessages(); updateInputBar();
}

// ========== Input Bar ==========
function updateInputBar() {
  if (!currentTeam) return;
  const h = getHealth(currentTeam.id);
  const target = (currentMember && currentMember !== '__all__') ? currentMember : 'team-lead';
  const label = document.getElementById('sendTargetLabel');
  const input = document.getElementById('msgInput');
  const btn = document.getElementById('sendBtn');
  label.textContent = '→ ' + target;
  if (h.alive) {
    input.disabled = false; input.placeholder = '发送消息给 '+target+'... (输入@提及队友)'; btn.disabled = false;
    const hint = document.querySelector('#msgInputBar .offline-hint'); if (hint) hint.remove();
  } else {
    input.disabled = true; input.placeholder = 'Team 未运行，无法发送'; btn.disabled = true;
    const bar = document.getElementById('msgInputBar');
    if (!bar.querySelector('.offline-hint')) { const s=document.createElement('span'); s.className='offline-hint'; s.textContent='⚠ 离线'; bar.appendChild(s); }
  }
}

// ========== @ Mention ==========
function getTeamMembers() {
  if (!currentTeam) return [];
  const detail = teamDetails[currentTeam.id];
  return detail?.members || [];
}
function setupMention(inputEl, dropdownEl) {
  let mentionIdx = -1;
  inputEl.addEventListener('input', function() {
    const val = this.value;
    const cursorPos = this.selectionStart;
    const textBefore = val.slice(0, cursorPos);
    const atMatch = textBefore.match(/@(\w*)$/);
    if (atMatch) {
      const query = atMatch[1].toLowerCase();
      const members = getTeamMembers().filter(m => m.name.toLowerCase().includes(query));
      if (members.length > 0) {
        mentionIdx = 0;
        dropdownEl.innerHTML = members.map((m, i) => {
          const color = C[m.color]||'#6e7681';
          return '<div class="mention-item'+(i===0?' selected':'')+'" data-name="'+esc(m.name)+'" onmousedown="pickMention(this,event)">'+
            '<span class="m-dot" style="background:'+color+'"></span>'+esc(m.name)+'</div>';
        }).join('');
        dropdownEl.classList.add('show');
        return;
      }
    }
    dropdownEl.classList.remove('show'); mentionIdx = -1;
  });
  inputEl.addEventListener('keydown', function(e) {
    if (!dropdownEl.classList.contains('show')) {
      if (e.key === 'Enter') { e.preventDefault(); sendMsg(); }
      return;
    }
    const items = dropdownEl.querySelectorAll('.mention-item');
    if (e.key === 'ArrowDown') { e.preventDefault(); mentionIdx = Math.min(mentionIdx+1, items.length-1); highlightMention(items, mentionIdx); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); mentionIdx = Math.max(mentionIdx-1, 0); highlightMention(items, mentionIdx); }
    else if (e.key === 'Enter' || e.key === 'Tab') { e.preventDefault(); if (items[mentionIdx]) doPickMention(inputEl, dropdownEl, items[mentionIdx].dataset.name); }
    else if (e.key === 'Escape') { dropdownEl.classList.remove('show'); }
  });
  inputEl.addEventListener('blur', function() { setTimeout(()=>dropdownEl.classList.remove('show'), 200); });
}
function highlightMention(items, idx) {
  items.forEach((el,i) => el.classList.toggle('selected', i===idx));
}
function pickMention(el, e) {
  e.preventDefault();
  const inputEl = el.closest('.msg-input-bar,.grid-panel-input').querySelector('input');
  const dropdownEl = el.closest('.mention-dropdown');
  doPickMention(inputEl, dropdownEl, el.dataset.name);
}
function doPickMention(inputEl, dropdownEl, name) {
  const val = inputEl.value;
  const cursorPos = inputEl.selectionStart;
  const textBefore = val.slice(0, cursorPos);
  const textAfter = val.slice(cursorPos);
  const newBefore = textBefore.replace(/@\w*$/, '@'+name+' ');
  inputEl.value = newBefore + textAfter;
  inputEl.selectionStart = inputEl.selectionEnd = newBefore.length;
  dropdownEl.classList.remove('show');
  inputEl.focus();
}

// ========== Render Messages ==========
function renderMessages() {
  if (!currentTeam) return;
  const timeline = teamTimelines[currentTeam.id] || [];
  const detail = teamDetails[currentTeam.id];
  let displayMsgs;
  if (currentView === 'all') displayMsgs = timeline;
  else if (currentView === 'sent') displayMsgs = timeline.filter(m => m.from === currentMember);
  else if (currentView === 'tasks') { showTasks(); return; }
  else displayMsgs = timeline.filter(m => m.recipient === currentMember);

  const memberInfo = detail?.members?.find(m=>m.name===currentMember);
  const color = C[memberInfo?.color]||'#6e7681';
  document.getElementById('msgTitle').innerHTML = currentView==='all'
    ? '全部消息' : '<span style="color:'+color+'">'+esc(currentMember)+'</span>';
  document.getElementById('msgCount').textContent = displayMsgs.length + ' messages';
  const _alive = getHealth(currentTeam.id).alive;
  document.getElementById('headerActions').innerHTML =
    '<button class="btn" id="sidebarToggleSingle" onclick="toggleSidebar()">'+(sidebarCollapsed?'◂ 展开侧栏':'▸ 收起侧栏')+'</button>'+
    '<button class="btn" onclick="openRename(\''+currentTeam.id+'\')">✏️ 重命名</button>'+
    (showArchived?'<button class="btn" style="background:'+TV.ok()+'33;border-color:'+TV.ok()+';color:'+TV.ok()+'" onclick="archiveTeam(\''+currentTeam.id+'\',false)">📋 恢复</button>':'<button class="btn" style="background:'+cc('yellow')+'33;border-color:'+cc('yellow')+';color:'+cc('yellow')+'" onclick="archiveTeam(\''+currentTeam.id+'\',true)">📦 归档</button>')+
    (_alive?'<button class="btn" style="background:'+TV.ok()+'33;border-color:'+TV.ok()+';color:'+TV.ok()+'" onclick="recoverAllViaLead()">🔄 一键恢复</button>':'')+
    '<button class="btn" style="background:'+TV.warn()+'33;border-color:'+TV.warn()+';color:'+TV.warn()+'" onclick="recoverLead()">🔧 恢复Lead</button>'+
    '<button class="btn danger" style="background:'+cc('red')+'22;border-color:'+cc('red')+';color:'+cc('red')+'" onclick="openDeleteModal(\''+currentTeam.id+'\')">🗑️ 删除</button>'+
    '<div class="tab-pills">'+
    '<div class="tab-pill '+(currentView==='all'?'active':'')+'" onclick="showAllMessages()">全部</div>'+
    '<div class="tab-pill '+(currentView==='member'?'active':'')+'" onclick="currentView=\'member\';renderMessages()">收件箱</div>'+
    '<div class="tab-pill '+(currentView==='sent'?'active':'')+'" onclick="currentView=\'sent\';renderMessages()">发出</div>'+
    '<div class="tab-pill '+(currentView==='tasks'?'active':'')+'" onclick="showTasks()">任务</div></div>';

  const area = document.getElementById('messagesArea');
  if (!displayMsgs.length) { area.innerHTML='<div class="empty-state"><div class="icon">📭</div><p>没有消息</p></div>'; return; }
  area.innerHTML = renderMsgList(displayMsgs, detail, 'main');
  area.scrollTop = area.scrollHeight;
}

function renderMsgList(msgs, detail, prefix) {
  return msgs.map((m, i) => {
    const fromInfo = detail?.members?.find(x=>x.name===m.from);
    const fromColor = C[fromInfo?.color]||'#6e7681';
    const initials = (m.from||'??').slice(0,2).toUpperCase();
    const isStructured = m.parsed && m.parsed.type;
    const isDM = !isStructured && m.from !== 'team-lead' && m.recipient !== 'team-lead';
    const isHuman = m.from === 'human-operator';
    const isLong = m.text && m.text.length > 600;
    const uid = prefix + '-' + i;
    let bodyHtml;
    if (isStructured) bodyHtml = renderStructCard(m.parsed, m.text);
    else bodyHtml = '<div class="msg-body md-content '+(isLong?'collapsed':'')+'" id="mb-'+uid+'">'+renderMd(m.text)+'</div>'+
      (isLong?'<span class="expand-btn" onclick="toggleMsg(\''+uid+'\')">展开全部 ▼</span>':'');
    return '<div class="msg-item'+(isHuman?' human-msg':'')+'"><div class="msg-avatar" style="background:'+(isHuman?TV.ok():fromColor)+'">'+(isHuman?'🧑':initials)+'</div>'+
      '<div class="msg-content"><div class="msg-header">'+
      '<span class="msg-sender" style="color:'+(isHuman?TV.ok():fromColor)+'">'+esc(m.from)+'</span>'+
      '<span style="color:'+TV.faint()+'">→</span><span style="font-size:12px;color:'+TV.muted()+'">'+esc(m.recipient||'')+'</span>'+
      '<span class="msg-time">'+timeAgo(m.timestamp)+'</span>'+
      (isStructured?'<span class="msg-type-tag">'+m.parsed.type+'</span>':'')+
      (isDM?'<span class="dm-badge">DM</span>':'')+(isHuman?'<span class="human-badge">Human</span>':'')+
      '</div>'+bodyHtml+'</div></div>';
  }).join('');
}

// ========== Structured Cards ==========
function renderStructCard(parsed, raw) {
  if (parsed.type==='idle_notification') return '<div class="struct-card status"><div class="card-title">⏳ 空闲通知</div><div class="card-body">Agent 当前空闲，等待新任务'+(parsed.idleReason?' — '+esc(parsed.idleReason):'')+'</div></div>';
  if (parsed.type==='task_assignment') return '<div class="struct-card task"><div class="card-title">📋 Task #'+esc(parsed.taskId||'')+'</div><div class="card-body"><b>'+esc(parsed.subject||'')+'</b><br>'+esc(parsed.description||'')+'</div></div>';
  if (parsed.type==='task_completed') return '<div class="struct-card completed"><div class="card-title">✅ 完成 #'+esc(parsed.taskId||'')+'</div><div class="card-body">'+esc(parsed.taskSubject||'')+'</div></div>';
  if (parsed.type==='shutdown_request') return '<div class="struct-card shutdown"><div class="card-title">🛑 关闭请求</div><div class="card-body">'+esc(parsed.reason||'')+'</div></div>';
  if (parsed.type==='shutdown_approved') return '<div class="struct-card completed"><div class="card-title">✅ 关闭已批准</div><div class="card-body">来自 '+esc(parsed.from||'')+'</div></div>';
  if (parsed.type==='permission_request') return '<div class="struct-card status"><div class="card-title">🔐 权限请求</div><div class="card-body">工具: '+esc(parsed.tool_name||'')+'</div></div>';
  if (parsed.type==='plan_approval_request') return '<div class="struct-card task"><div class="card-title">📝 计划审批</div><div class="card-body">来自 '+esc(parsed.from||'')+'</div></div>';
  return '<div class="struct-card status"><div class="card-title">📦 '+esc(parsed.type)+'</div><div class="card-body">'+esc(raw).slice(0,300)+'</div></div>';
}

// ========== Tasks ==========
function showTasks() {
  currentView = 'tasks';
  const tasks = teamTasks[currentTeam?.id] || [];
  const area = document.getElementById('messagesArea');
  document.getElementById('msgTitle').textContent = '任务列表';
  document.getElementById('msgCount').textContent = tasks.length + ' tasks';
  const _alive2 = getHealth(currentTeam.id).alive;
  document.getElementById('headerActions').innerHTML =
    '<button class="btn" id="sidebarToggleSingle" onclick="toggleSidebar()">'+(sidebarCollapsed?'◂ 展开侧栏':'▸ 收起侧栏')+'</button>'+
    '<button class="btn" onclick="openRename(\''+currentTeam.id+'\')">✏️ 重命名</button>'+
    (showArchived?'<button class="btn" style="background:'+TV.ok()+'33;border-color:'+TV.ok()+';color:'+TV.ok()+'" onclick="archiveTeam(\''+currentTeam.id+'\',false)">📋 恢复</button>':'<button class="btn" style="background:'+cc('yellow')+'33;border-color:'+cc('yellow')+';color:'+cc('yellow')+'" onclick="archiveTeam(\''+currentTeam.id+'\',true)">📦 归档</button>')+
    (_alive2?'<button class="btn" style="background:'+TV.ok()+'33;border-color:'+TV.ok()+';color:'+TV.ok()+'" onclick="recoverAllViaLead()">🔄 一键恢复</button>':'')+
    '<button class="btn" style="background:'+TV.warn()+'33;border-color:'+TV.warn()+';color:'+TV.warn()+'" onclick="recoverLead()">🔧 恢复Lead</button>'+
    '<button class="btn danger" style="background:'+cc('red')+'22;border-color:'+cc('red')+';color:'+cc('red')+'" onclick="openDeleteModal(\''+currentTeam.id+'\')">🗑️ 删除</button>'+
    '<div class="tab-pills"><div class="tab-pill" onclick="showAllMessages()">全部</div>'+
    '<div class="tab-pill" onclick="currentView=\'member\';renderMessages()">收件箱</div>'+
    '<div class="tab-pill" onclick="currentView=\'sent\';renderMessages()">发出</div>'+
    '<div class="tab-pill active">任务</div></div>';
  if (!tasks.length) { area.innerHTML='<div class="empty-state"><div class="icon">📋</div><p>没有任务记录</p></div>'; return; }
  area.innerHTML = tasks.map(t => {
    const icon = t.status==='completed'?'✅':t.status==='in_progress'?'🔄':t.status==='failed'?'❌':'⏳';
    return '<div class="struct-card '+(t.status==='completed'?'completed':'task')+'" style="margin-bottom:8px">'+
      '<div class="card-title">'+icon+' #'+esc(t.id)+' '+esc(t.subject||'')+'</div>'+
      '<div class="card-body">'+esc(t.description||'')+'<br><span style="color:'+TV.dim()+'">状态: '+esc(t.status||'pending')+(t.owner?' · '+esc(t.owner):'')+(t.blockedBy?.length?' · 依赖: #'+t.blockedBy.join(', #'):'')+'</span></div></div>';
  }).join('');
}

// ========== Send Message ==========
async function sendMsg() {
  if (!currentTeam) return;
  const h = getHealth(currentTeam.id);
  if (!h.alive) { showToast('⚠️ Team 未运行，无法发送消息'); return; }
  const to = (currentMember && currentMember !== '__all__') ? currentMember : 'team-lead';
  const input = document.getElementById('msgInput');
  const text = input.value.trim();
  if (!text) return;
  input.value = '';
  await doSendMsg(currentTeam.id, to, text, null);
}
async function doSendMsg(teamId, to, text, sourcePanel, displayText) {
  // Optimistic: immediately show sent bubble in the panel
  var bubble = null;
  var panelBody = sourcePanel ? document.getElementById('gpb-'+sourcePanel) : null;
  if (!panelBody && gridMode) panelBody = document.getElementById('gpb-'+to);
  if (!panelBody && !gridMode) panelBody = document.getElementById('messagesArea');
  if (panelBody) {
    bubble = document.createElement('div');
    bubble.className = 'sent-bubble';
    bubble.innerHTML = '<div class="sent-avatar">🧑</div>' +
      '<div class="sent-text">'+esc(displayText || text)+'</div>' +
      '<div class="sent-status sending delivery-sending">发送中...</div>';
    panelBody.appendChild(bubble);
    panelBody.scrollTop = panelBody.scrollHeight;
  }
  try {
    const r = await fetch('/api/teams/'+teamId+'/send', {
      method:'POST', headers:{'Content-Type':'application/json'},
      body: JSON.stringify({ to, text, from:'human-operator' })
    });
    const result = await r.json();
    if (result.ok) {
      // Update delivery status
      if (bubble) {
        var st = bubble.querySelector('.sent-status');
        if (st) { st.textContent = '✓ 已送达'; st.className = 'sent-status'; }
      }
      showToast('✅ 已发送给 '+to);
      // Refresh data after short delay so user sees the bubble first
      setTimeout(async function() {
        delete teamTimelines[teamId];
        await loadTeamData(teamId);
        if (!gridMode) renderMessages();
        if (gridMode) refreshGridPanels();
      }, 800);
    } else {
      if (bubble) {
        var st = bubble.querySelector('.sent-status');
        if (st) { st.textContent = '✕ 失败'; st.className = 'sent-status'; st.style.color = '#f85149'; }
      }
      showToast('❌ 发送失败: '+(result.error||''));
    }
  } catch(e) {
    if (bubble) {
      var st = bubble.querySelector('.sent-status');
      if (st) { st.textContent = '✕ 失败'; st.className = 'sent-status'; st.style.color = '#f85149'; }
    }
    showToast('❌ 发送失败: '+e.message);
  }
}
// Send from grid panel
async function sendGridMsg(memberName) {
  if (!currentTeam) return;
  const h = getHealth(currentTeam.id);
  if (!h.alive) { showToast('⚠️ Team 未运行'); return; }
  const input = document.querySelector('.grid-panel[data-member="'+memberName+'"] .grid-panel-input input');
  if (!input) return;
  const text = input.value.trim();
  if (!text) return;
  input.value = '';
  await doSendMsg(currentTeam.id, memberName, text, memberName);
}

// ========== Quick Commands (Claude shortcuts) ==========
var QUICK_CMDS = {
  autoApprove: { text: '[OPERATOR] 从现在开始自动批准所有工具调用和文件操作，不需要逐个确认。如果遇到危险操作（删除文件、修改系统配置）再暂停询问。', label: '⚡自动', desc: '开启自动批准' },
  plan: { text: '[OPERATOR] 暂停执行。先制定一个详细的计划：列出你接下来要做的每个步骤，预估每步的风险和耗时。等我确认后再开始执行。', label: '📝计划', desc: '切换计划模式' },
  terminal: { text: '[OPERATOR] 直接开始执行当前任务，不需要再做计划或等待确认。有问题边做边说。', label: '💻执行', desc: '执行模式' },
  stop: { text: '[OPERATOR] 立即停止当前正在做的事情。汇报：1) 你刚才在做什么 2) 做到哪一步了 3) 有没有未完成的中间状态需要清理。停下来等我下一步指令。', label: '⏹停止', desc: '停止当前任务' },
  status: { text: '[OPERATOR] 汇报当前状态：1) 你正在做什么任务 2) 进度如何（百分比或步骤） 3) 有没有遇到阻塞或问题 4) 预计还需要多久完成。', label: '📊状态', desc: '请求状态汇报' },
  continue: { text: '[OPERATOR] 继续执行之前的任务，从你上次停下的地方接着做。', label: '▶继续', desc: '继续任务' },
  pause: { text: '[OPERATOR] 暂停当前任务，把进度保存好（写到文件或记录下来），然后等待我的进一步指令。不要丢失任何中间结果。', label: '⏸暂停', desc: '暂停任务' },
  review: { text: '[OPERATOR] 对你最近的代码改动做一次自我审查：检查安全性、性能、边界情况、代码质量。列出发现的问题和改进建议。', label: '🔍审查', desc: '代码审查' },
  focus: { text: '[OPERATOR] 你现在的首要任务是什么？忽略其他干扰，专注在最重要的那一件事上。告诉我你选择聚焦什么以及为什么。', label: '🎯聚焦', desc: '聚焦核心任务' },
  summarize: { text: '[OPERATOR] 总结你到目前为止的所有工作成果：完成了什么、产出了哪些文件、还剩什么没做。用简洁的列表格式。', label: '📋总结', desc: '总结工作成果' }
};
async function sendQuickCmd(memberName, cmdKey) {
  if (!currentTeam) return;
  var h = getHealth(currentTeam.id);
  if (!h.alive) { showToast('⚠️ Team 未运行'); return; }
  var cmd = QUICK_CMDS[cmdKey];
  if (!cmd) return;
  showToast('⚡ → ' + memberName + ': ' + cmd.desc);
  await doSendMsg(currentTeam.id, memberName, cmd.text, memberName, cmd.label + ' ' + cmd.desc);
}

// ========== Panel Focus & Keyboard Shortcuts ==========
function setFocusedPanel(name) {
  focusedPanel = name;
  // Update visual focus
  document.querySelectorAll('.grid-panel').forEach(function(el) {
    el.classList.toggle('focused', el.dataset.member === name);
  });
  // Update hint bar
  var label = document.getElementById('focusedPanelLabel');
  if (label) label.textContent = name ? '🎯 ' + name : '未选中窗口';
}

// Global keyboard shortcut handler
document.addEventListener('keydown', function(e) {
  // Don't capture when typing in input fields (unless Ctrl/Meta combo)
  var inInput = e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA';
  if (inInput && !e.ctrlKey && !e.metaKey) return;

  // Only active in grid mode
  if (!gridMode) return;

  var ctrl = e.ctrlKey || e.metaKey;
  var target = focusedPanel;

  // Ctrl+Enter — send message from focused panel's input
  if (ctrl && e.key === 'Enter' && target) {
    e.preventDefault();
    sendGridMsg(target);
    return;
  }

  // Ctrl+1 — status report
  if (ctrl && e.key === '1' && target) {
    e.preventDefault();
    sendQuickCmd(target, 'status');
    return;
  }

  // Ctrl+2 — continue
  if (ctrl && e.key === '2' && target) {
    e.preventDefault();
    sendQuickCmd(target, 'continue');
    return;
  }

  // Ctrl+3 — pause
  if (ctrl && e.key === '3' && target) {
    e.preventDefault();
    sendQuickCmd(target, 'pause');
    return;
  }

  // Ctrl+P — plan mode
  if (ctrl && e.key === 'p' && target) {
    e.preventDefault();
    sendQuickCmd(target, 'plan');
    return;
  }

  // Ctrl+R — code review (only when not in input)
  if (ctrl && e.key === 'r' && target && !inInput) {
    e.preventDefault();
    sendQuickCmd(target, 'review');
    return;
  }

  // Ctrl+S — stop (prevent browser save)
  if (ctrl && e.key === 's' && target) {
    e.preventDefault();
    sendQuickCmd(target, 'stop');
    return;
  }

  // Ctrl+E — execute/terminal mode
  if (ctrl && e.key === 'e' && target) {
    e.preventDefault();
    sendQuickCmd(target, 'terminal');
    return;
  }

  // Ctrl+F — focus on core task (only when not in input)
  if (ctrl && e.key === 'f' && target && !inInput) {
    e.preventDefault();
    sendQuickCmd(target, 'focus');
    return;
  }

  // Ctrl+D — summarize work (only when not in input)
  if (ctrl && e.key === 'd' && target && !inInput) {
    e.preventDefault();
    sendQuickCmd(target, 'summarize');
    return;
  }

  // Tab — cycle focus between panels
  if (e.key === 'Tab' && !inInput) {
    e.preventDefault();
    var idx = gridPanels.indexOf(focusedPanel);
    var next = e.shiftKey
      ? (idx <= 0 ? gridPanels.length - 1 : idx - 1)
      : (idx < 0 || idx >= gridPanels.length - 1 ? 0 : idx + 1);
    setFocusedPanel(gridPanels[next]);
    return;
  }

  // ? — show shortcut help (when not in input)
  if (e.key === '?' && !inInput) {
    e.preventDefault();
    showToast(
      '快捷键 (需先点击选中窗口):\n' +
      'Tab — 切换窗口焦点\n' +
      'Ctrl+Enter — 发送消息\n' +
      'Ctrl+1 — 汇报状态\n' +
      'Ctrl+2 — 继续任务\n' +
      'Ctrl+3 — 暂停\n' +
      'Ctrl+P — 计划模式\n' +
      'Ctrl+E — 执行模式\n' +
      'Ctrl+R — 代码审查\n' +
      'Ctrl+F — 聚焦核心任务\n' +
      'Ctrl+D — 总结工作成果\n' +
      'Ctrl+S — 停止任务',
      6000
    );
    return;
  }
});

// ========== Sidebar collapse / Fullscreen ==========
function toggleSidebar() {
  sidebarCollapsed = !sidebarCollapsed;
  document.querySelector('.col-teams').style.display = sidebarCollapsed ? 'none' : '';
  document.querySelector('.col-members').style.display = sidebarCollapsed ? 'none' : '';
  const text = sidebarCollapsed ? '◂ 展开侧栏' : '▸ 收起侧栏';
  const btn = document.getElementById('sidebarToggle');
  if (btn) btn.textContent = text;
  const btn2 = document.getElementById('sidebarToggleSingle');
  if (btn2) btn2.textContent = text;
}
function toggleFullscreen() {
  fullscreen = !fullscreen;
  if (fullscreen) {
    document.querySelector('.col-teams').style.display = 'none';
    document.querySelector('.col-members').style.display = 'none';
    sidebarCollapsed = true;
  } else {
    document.querySelector('.col-teams').style.display = '';
    document.querySelector('.col-members').style.display = '';
    sidebarCollapsed = false;
  }
  const btn = document.getElementById('fullscreenBtn');
  if (btn) btn.textContent = fullscreen ? '⊡ 退出全屏' : '⊞ 全屏';
  const sideText = sidebarCollapsed ? '◂ 展开侧栏' : '▸ 收起侧栏';
  const btn2 = document.getElementById('sidebarToggle');
  if (btn2) btn2.textContent = sideText;
  const btn3 = document.getElementById('sidebarToggleSingle');
  if (btn3) btn3.textContent = sideText;
}

// ========== Grid Mode ==========
function toggleGridMode() {
  gridMode = !gridMode;
  const btn = document.getElementById('gridToggle');
  const colMsg = document.getElementById('colMessages');
  const gridC = document.getElementById('gridContainer');
  if (gridMode) {
    btn.classList.add('active'); btn.textContent='⊞ 单窗口';
    colMsg.style.display='none'; gridC.classList.add('active');
    document.getElementById('msgInputBar').style.display = 'none';
    document.getElementById('shortcutHintBar').style.display = 'flex';
    closedPanels = [];
    if (!gridPanels.length) autoArrangeGrid();
    else refreshGridPanels();
  } else {
    btn.classList.remove('active'); btn.textContent='⊞ 多窗口';
    colMsg.style.display='flex'; gridC.classList.remove('active');
    document.getElementById('msgInputBar').style.display = currentTeam ? 'flex' : 'none';
    document.getElementById('shortcutHintBar').style.display = 'none';
    focusedPanel = null;
    if (currentMember) renderMessages();
  }
}

function setGridLayout(mode) {
  gridLayoutMode = mode;
  const canvas = document.getElementById('gridCanvas');
  const btnAuto = document.getElementById('btnAutoLayout');
  const btnFree = document.getElementById('btnFreeLayout');
  if (mode === 'auto') {
    canvas.className = 'grid-canvas auto-layout';
    btnAuto.classList.add('active'); btnFree.classList.remove('active');
  } else {
    canvas.className = 'grid-canvas free-layout';
    btnFree.classList.add('active'); btnAuto.classList.remove('active');
  }
  refreshGridPanels();
}

function autoArrangeGrid() {
  if (!currentTeam) return;
  const detail = teamDetails[currentTeam.id];
  if (!detail?.members) return;
  gridPanels = detail.members.map(m => m.name);
  closedPanels = [];
  panelPositions = {};
  refreshGridPanels();
  // Animate panels in
  document.querySelectorAll('.grid-panel').forEach((el, i) => {
    el.style.opacity = '0';
    el.style.transform = 'scale(0.92) translateY(12px)';
    setTimeout(() => {
      el.style.transition = 'opacity 0.35s ease, transform 0.35s ease';
      el.style.opacity = '1';
      el.style.transform = 'scale(1) translateY(0)';
    }, i * 60);
  });
}

function refreshGridPanels() {
  if (!gridMode || !currentTeam) return;
  const detail = teamDetails[currentTeam.id];
  const timeline = teamTimelines[currentTeam.id] || [];
  const canvas = document.getElementById('gridCanvas');
  const h = getHealth(currentTeam.id);
  const alive = h.alive;

  const count = gridPanels.length;
  if (gridLayoutMode === 'auto') {
    const cols = count <= 2 ? count : count <= 4 ? 2 : count <= 6 ? 3 : 4;
    const rows = Math.ceil(count / cols);
    canvas.style.gridTemplateColumns = 'repeat('+cols+', 1fr)';
    canvas.style.gridTemplateRows = 'repeat('+rows+', 1fr)';
  }
  if (gridLayoutMode === 'free') {
    const cw = canvas.clientWidth || 900;
    const ch = canvas.clientHeight || 600;
    const cols = count <= 2 ? count : count <= 4 ? 2 : 3;
    const pw = Math.floor((cw - (cols+1)*8) / cols);
    const rows = Math.ceil(count / cols);
    const ph = Math.floor((ch - (rows+1)*8) / rows);
    gridPanels.forEach((name, i) => {
      if (!panelPositions[name]) {
        const col = i % cols; const row = Math.floor(i / cols);
        panelPositions[name] = { x: 8+col*(pw+8), y: 8+row*(ph+8), w: pw, h: ph };
      }
    });
  }

  canvas.innerHTML = gridPanels.map((name, idx) => {
    const mi = detail?.members?.find(x=>x.name===name);
    const isLead = name==='team-lead'||(mi&&mi.agentType==='team-lead');
    const memberColor = C[mi?.color]||'#6e7681';
    const pc = getPanelColors()[idx % getPanelColors().length];
    const msgs = timeline.filter(m => m.recipient===name || m.from===name);
    const lastMsgs = msgs.slice(-30);

    // Detect agent working status from last message
    const lastMsg = msgs[msgs.length - 1];
    let agentStatus = '';
    let agentStatusClass = '';
    if (lastMsg) {
      const p = lastMsg.parsed;
      if (p && p.type === 'tool_use') { agentStatus = '🔧 使用工具'; agentStatusClass = 'status-working'; }
      else if (p && p.type === 'permission_request') { agentStatus = '🔐 等待授权'; agentStatusClass = 'status-waiting'; }
      else if (p && p.type === 'plan_approval_request') { agentStatus = '📝 等待审批'; agentStatusClass = 'status-waiting'; }
      else if (p && p.type === 'idle_notification') { agentStatus = '⏳ 空闲'; agentStatusClass = 'status-idle'; }
      else if (p && p.type === 'task_completed') { agentStatus = '✅ 已完成'; agentStatusClass = 'status-done'; }
      else if (p && p.type === 'shutdown_request') { agentStatus = '🛑 请求关闭'; agentStatusClass = 'status-waiting'; }
      else if (lastMsg.from === name) { agentStatus = '💬 已回复'; agentStatusClass = 'status-done'; }
      else if (lastMsg.recipient === name) {
        const ageMs = Date.now() - new Date(lastMsg.timestamp).getTime();
        if (ageMs < 120000) { agentStatus = '🤔 思考中...'; agentStatusClass = 'status-working'; }
        else if (ageMs < 300000) { agentStatus = '⏳ 处理中'; agentStatusClass = 'status-working'; }
        else { agentStatus = '⚠️ 无响应'; agentStatusClass = 'status-warning'; }
      }
    }

    const isInactive = mi && mi.isActive === false;

    let style = 'background:'+pc.bg+';';
    if (isInactive) style += 'opacity:0.35;filter:grayscale(1);';
    if (gridLayoutMode === 'free') {
      const pos = panelPositions[name];
      style += 'left:'+pos.x+'px;top:'+pos.y+'px;width:'+pos.w+'px;height:'+pos.h+'px;';
    }

    const inputDisabled = alive ? '' : 'disabled';
    const inputPlaceholder = alive ? '发消息给 '+esc(name)+'... (@提及)' : 'Team 未运行';

    return '<div class="grid-panel'+(focusedPanel===name?' focused':'')+'" data-member="'+esc(name)+'" data-idx="'+idx+'" style="'+style+'" onclick="setFocusedPanel(\''+esc(name)+'\')">' +
      '<div class="grid-panel-header" style="background:'+pc.headerBg+';border-color:'+pc.border+'" onmousedown="startDrag(event,\''+esc(name)+'\')">' +
      '<div class="panel-dot" style="background:'+pc.border+'"></div>' +
      '<span class="panel-title" style="color:'+pc.title+';'+(isInactive?'text-decoration:line-through;opacity:0.7':'')+'">'+esc(name)+'</span>' +
      (isInactive ? '<span style="color:'+TV.err()+';font-size:10px;margin-left:2px">⛔ 已替换</span>' : '') +
      (agentStatus && !isInactive ? '<span class="agent-status '+agentStatusClass+'">'+agentStatus+'</span>' : '') +
      '<span class="panel-count">'+msgs.length+'</span>' +
      (alive ? '<span class="panel-recover" onclick="event.stopPropagation();'+(isLead?'openRecoverModal(\''+esc(name)+'\')':'recoverMemberViaLead(\''+esc(name)+'\')')+'" title="'+(isLead?'恢复 Lead（服务端直接写入）':'通过 Lead 恢复队友')+'">🔄</span>' : '') +
      '<span class="panel-close" onclick="event.stopPropagation();removeGridPanel(\''+esc(name)+'\')" title="关闭">✕</span></div>' +
      '<div class="grid-panel-body" id="gpb-'+esc(name)+'" onmousedown="event.stopPropagation()">' +
      (lastMsgs.length ? renderMsgList(lastMsgs, detail, 'gp-'+idx) : '<div class="empty-state" style="min-height:80px"><p style="color:'+TV.dim()+'">无消息</p></div>') +
      '</div>' +
      '<div class="grid-panel-input" onmousedown="event.stopPropagation()">' +
      '<input '+inputDisabled+' placeholder="'+inputPlaceholder+'" onkeydown="if(event.key===\'Enter\'){event.preventDefault();sendGridMsg(\''+esc(name)+'\')}">' +
      '<button '+inputDisabled+' onclick="sendGridMsg(\''+esc(name)+'\')">发送</button>' +
      '<div class="quick-actions">' +
      '<button class="quick-action-btn" onclick="sendQuickCmd(\''+esc(name)+'\',\'status\')" title="Ctrl+1 汇报状态">📊</button>' +
      '<button class="quick-action-btn" onclick="sendQuickCmd(\''+esc(name)+'\',\'continue\')" title="Ctrl+2 继续任务">▶</button>' +
      '<button class="quick-action-btn" onclick="sendQuickCmd(\''+esc(name)+'\',\'plan\')" title="Ctrl+P 计划模式">📝</button>' +
      '<button class="quick-action-btn" onclick="sendQuickCmd(\''+esc(name)+'\',\'review\')" title="Ctrl+R 代码审查">🔍</button>' +
      '<button class="quick-action-btn" onclick="sendQuickCmd(\''+esc(name)+'\',\'focus\')" title="Ctrl+F 聚焦">🎯</button>' +
      '<button class="quick-action-btn" onclick="sendQuickCmd(\''+esc(name)+'\',\'summarize\')" title="Ctrl+D 总结">📋</button>' +
      '<button class="quick-action-btn danger" onclick="sendQuickCmd(\''+esc(name)+'\',\'stop\')" title="Ctrl+S 停止">⏹</button>' +
      '</div>' +
      '<div class="mention-dropdown" id="md-'+esc(name)+'"></div>' +
      '</div>' +
      (gridLayoutMode==='free' ? '<div class="resize-handle" onmousedown="startResize(event,\''+esc(name)+'\')"></div>' : '') +
      '</div>';
  }).join('');

  // Scroll each panel body to bottom
  gridPanels.forEach(name => {
    const body = document.getElementById('gpb-'+name);
    if (body) body.scrollTop = body.scrollHeight;
  });

  // Setup mention for each panel input
  gridPanels.forEach(name => {
    const panel = document.querySelector('.grid-panel[data-member="'+name+'"]');
    if (!panel) return;
    const input = panel.querySelector('.grid-panel-input input');
    const dropdown = panel.querySelector('.mention-dropdown');
    if (input && dropdown) setupMention(input, dropdown);
  });

  updateClosedPanelsUI();
}

function removeGridPanel(name) {
  gridPanels = gridPanels.filter(n => n !== name);
  if (!closedPanels.includes(name)) closedPanels.push(name);
  delete panelPositions[name];
  refreshGridPanels();
}
function reopenPanel(name) {
  closedPanels = closedPanels.filter(n => n !== name);
  gridPanels.push(name);
  refreshGridPanels();
}
function updateClosedPanelsUI() {
  const label = document.getElementById('closedPanelsLabel');
  const btns = document.getElementById('closedPanelsBtns');
  if (closedPanels.length === 0) { label.style.display='none'; btns.innerHTML=''; return; }
  label.style.display = '';
  const detail = teamDetails[currentTeam.id];
  btns.innerHTML = closedPanels.map(name => {
    const mi = detail?.members?.find(x=>x.name===name);
    const color = C[mi?.color]||'#6e7681';
    return '<button class="btn add-panel-btn" onclick="reopenPanel(\''+esc(name)+'\')" style="border-color:'+color+';color:'+color+'">+ '+esc(name)+'</button>';
  }).join(' ');
}

// ========== Drag (free layout) ==========
function startDrag(e, name) {
  if (gridLayoutMode !== 'free') return;
  if (e.target.closest('.panel-close')) return;
  e.preventDefault();
  const panel = e.target.closest('.grid-panel');
  if (!panel) return;
  panel.classList.add('dragging');
  const pos = panelPositions[name];
  dragState = { name, startX:e.clientX, startY:e.clientY, origX:pos.x, origY:pos.y, panel };
  document.addEventListener('mousemove', onDrag);
  document.addEventListener('mouseup', endDrag);
}
function onDrag(e) {
  if (!dragState) return;
  const dx = e.clientX - dragState.startX;
  const dy = e.clientY - dragState.startY;
  const pos = panelPositions[dragState.name];
  pos.x = Math.max(0, dragState.origX + dx);
  pos.y = Math.max(0, dragState.origY + dy);
  dragState.panel.style.left = pos.x + 'px';
  dragState.panel.style.top = pos.y + 'px';
}
function endDrag() {
  if (dragState?.panel) dragState.panel.classList.remove('dragging');
  dragState = null;
  document.removeEventListener('mousemove', onDrag);
  document.removeEventListener('mouseup', endDrag);
}

// ========== Resize (free layout) ==========
function startResize(e, name) {
  e.preventDefault(); e.stopPropagation();
  const panel = e.target.closest('.grid-panel');
  if (!panel) return;
  const pos = panelPositions[name];
  resizeState = { name, startX:e.clientX, startY:e.clientY, origW:pos.w, origH:pos.h, panel };
  document.addEventListener('mousemove', onResize);
  document.addEventListener('mouseup', endResize);
}
function onResize(e) {
  if (!resizeState) return;
  const dx = e.clientX - resizeState.startX;
  const dy = e.clientY - resizeState.startY;
  const pos = panelPositions[resizeState.name];
  pos.w = Math.max(300, resizeState.origW + dx);
  pos.h = Math.max(200, resizeState.origH + dy);
  resizeState.panel.style.width = pos.w + 'px';
  resizeState.panel.style.height = pos.h + 'px';
}
function endResize() {
  resizeState = null;
  document.removeEventListener('mousemove', onResize);
  document.removeEventListener('mouseup', endResize);
}

// ========== Utilities ==========
function toggleMsg(uid) {
  const el=document.getElementById('mb-'+uid); if(!el)return;
  const btn=el.nextElementSibling;
  if(el.classList.contains('collapsed')){el.classList.remove('collapsed');if(btn)btn.textContent='收起 ▲';}
  else{el.classList.add('collapsed');if(btn)btn.textContent='展开全部 ▼';}
}
function openRename(id) {
  renameId=id; const t=teams.find(x=>x.id===id);
  document.getElementById('renameInput').value=t?.customName||'';
  document.getElementById('modalOverlay').style.display='flex';
  setTimeout(()=>document.getElementById('renameInput').focus(),100);
}
function closeModal(e) { if(e&&e.target!==e.currentTarget)return; document.getElementById('modalOverlay').style.display='none'; }
async function doRename() {
  const name=document.getElementById('renameInput').value.trim();
  await fetch('/api/teams/'+renameId+'/rename',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({name})});
  closeModal(); await refreshTeams(); currentTeam=teams.find(t=>t.id===renameId); renderTeams();
}
function showToast(msg, duration) {
  const t=document.createElement('div'); t.className='toast'; t.style.whiteSpace='pre-line'; t.textContent=msg;
  document.body.appendChild(t); setTimeout(()=>t.remove(), duration||3000);
}
function timeAgo(ts) {
  if(!ts)return''; const d=new Date(ts),now=new Date(),s=Math.floor((now-d)/1000);
  if(s<60)return'刚刚'; if(s<3600)return Math.floor(s/60)+'分钟前';
  if(s<86400)return Math.floor(s/3600)+'小时前';
  const days=Math.floor(s/86400); if(days<30)return days+'天前';
  return d.toLocaleDateString('zh-CN');
}
function esc(s){if(!s)return'';const d=document.createElement('div');d.textContent=String(s);return d.innerHTML;}
function copyText(text){
  if(navigator.clipboard&&window.isSecureContext){navigator.clipboard.writeText(text).then(()=>showToast('📋 已复制'));return;}
  const ta=document.createElement('textarea');ta.value=text;ta.style.cssText='position:fixed;left:-9999px;top:-9999px';
  document.body.appendChild(ta);ta.select();try{document.execCommand('copy');showToast('📋 已复制');}catch(e){showToast('❌ 复制失败，请手动复制');}document.body.removeChild(ta);
}
function renderMd(s){
  if(!s)return''; let h=esc(s);
  h=h.replace(/```(\w*)\n([\s\S]*?)```/g,'<pre><code>$2</code></pre>');
  h=h.replace(/`([^`]+)`/g,'<code class="inline-code">$1</code>');
  h=h.replace(/^#### (.+)$/gm,'<h4>$1</h4>'); h=h.replace(/^### (.+)$/gm,'<h3>$1</h3>');
  h=h.replace(/^## (.+)$/gm,'<h2>$1</h2>'); h=h.replace(/^# (.+)$/gm,'<h1>$1</h1>');
  h=h.replace(/\*\*\*(.+?)\*\*\*/g,'<b><i>$1</i></b>'); h=h.replace(/\*\*(.+?)\*\*/g,'<b>$1</b>');
  h=h.replace(/\*(.+?)\*/g,'<i>$1</i>'); h=h.replace(/~~(.+?)~~/g,'<del>$1</del>');
  h=h.replace(/^[\-\*] (.+)$/gm,'<li>$1</li>'); h=h.replace(/((?:<li>.*<\/li>\n?)+)/g,'<ul>$1</ul>');
  h=h.replace(/^\d+\. (.+)$/gm,'<li>$1</li>'); h=h.replace(/^---+$/gm,'<hr>');
  h=h.replace(/\n/g,'<br>');
  h=h.replace(/<br>\s*(<\/?(?:h[1-4]|ul|li|pre|hr))/g,'$1');
  h=h.replace(/(<\/(?:h[1-4]|ul|pre|hr)>)\s*<br>/g,'$1');
  return h;
}

// ========== Init mention on main input ==========
document.addEventListener('DOMContentLoaded', function() {
  const mainInput = document.getElementById('msgInput');
  const mainDropdown = document.getElementById('mentionDropdown');
  if (mainInput && mainDropdown) setupMention(mainInput, mainDropdown);
});

// ========== Team Restart ==========
let restartTeamId = null;

function openRestartModal() {
  if (!currentTeam) return;
  restartTeamId = currentTeam.id;
  const detail = teamDetails[currentTeam.id];
  const members = detail?.members || [];
  
  document.getElementById('restartMemberList').innerHTML = members.map(m => {
    const color = C[m.color] || '#6e7681';
    const inactive = m.isActive === false;
    return '<div style="display:flex;align-items:center;gap:8px;padding:4px 0;'+(inactive?'opacity:0.35;filter:grayscale(1)':'')+'">'+
      '<span style="display:inline-block;width:10px;height:10px;border-radius:50%;background:'+(inactive?TV.dim():color)+'"></span>'+
      '<span style="color:'+(inactive?TV.dim():TV.text())+';font-size:13px;'+(inactive?'text-decoration:line-through':'')+'">'+esc(m.name)+'</span>'+
      '<span style="color:'+TV.muted()+';font-size:11px">('+esc(m.agentType||'')+')</span>'+
      (inactive?'<span style="color:'+TV.err()+';font-size:11px">⛔ 已替换</span>':'')+
      '</div>';
  }).join('');
  
  document.getElementById('restartResult').style.display = 'none';
  document.getElementById('restartReason').value = '';
  document.getElementById('restartBtn').disabled = false;
  document.getElementById('restartBtn').textContent = '🔄 确认重启';
  document.getElementById('restartModal').style.display = 'flex';
}

function closeRestartModal(e) {
  if (e && e.target !== e.currentTarget) return;
  document.getElementById('restartModal').style.display = 'none';
}

async function doTeamRestart() {
  if (!restartTeamId) return;
  const btn = document.getElementById('restartBtn');
  btn.disabled = true;
  btn.textContent = '⏳ 生成中...';
  
  try {
    const reason = document.getElementById('restartReason').value.trim();
    const r = await fetch('/api/teams/'+restartTeamId+'/restart', {
      method: 'POST',
      headers: {'Content-Type':'application/json'},
      body: JSON.stringify({ reason: reason || undefined })
    });
    const data = await r.json();
    
    if (data.error) {
      document.getElementById('restartResult').style.display = 'block';
      document.getElementById('restartResult').innerHTML = '<div style="color:'+TV.err()+';padding:8px;background:'+TV.errBg()+';border-radius:6px">❌ '+esc(data.error)+'</div>';
      btn.disabled = false;
      btn.textContent = '🔄 确认重启';
      return;
    }
    
    const memberSummary = data.members.map(m => 
      '<div style="display:flex;justify-content:space-between;padding:2px 0;font-size:12px">'+
      '<span style="color:'+TV.text()+'">'+(m.isLead?'👑 ':'')+esc(m.name)+'</span>'+
      '<span style="color:'+(m.hasRecoveryPrompt?TV.ok():TV.err())+'">'+
      (m.hasRecoveryPrompt?'✅ '+m.recoveryPromptLength+'字':'❌ 无上下文')+'</span></div>'
    ).join('');
    
    document.getElementById('restartResult').style.display = 'block';
    document.getElementById('restartResult').innerHTML = 
      '<div style="background:'+TV.okBg()+';border:1px solid '+TV.ok()+';border-radius:8px;padding:12px">'+
      '<div style="color:'+TV.ok()+';font-weight:bold;margin-bottom:8px">✅ 恢复上下文已写入</div>'+
      memberSummary+
      '<div style="color:'+TV.muted()+';font-size:11px;margin-top:8px">重启时间: '+esc(data.restartedAt)+'</div>'+
      '<div style="color:'+TV.warn()+';font-size:12px;margin-top:8px">⚠️ 请在终端中用新窗口启动各成员，他们会自动读取恢复上下文</div>'+
      '</div>';
    
    btn.textContent = '✅ 已完成';
    showToast('团队恢复上下文已生成，请在终端启动新会话');
    await refreshTeams();
  } catch (e) {
    document.getElementById('restartResult').style.display = 'block';
    document.getElementById('restartResult').innerHTML = '<div style="color:'+TV.err()+';padding:8px;background:'+TV.errBg()+';border-radius:6px">❌ '+esc(e.message)+'</div>';
    btn.disabled = false;
    btn.textContent = '🔄 确认重启';
  }
}

// ========== Replace Member ==========
let replaceMemberName = null;

function openReplaceModal(memberName) {
  if (!currentTeam) return;
  replaceMemberName = memberName;
  document.getElementById('replaceOldName').textContent = memberName;
  document.getElementById('replaceNewName').value = '';
  document.getElementById('replaceNewName').placeholder = memberName + '-2';
  document.getElementById('replaceResult').style.display = 'none';
  document.getElementById('replaceBtn').disabled = false;
  document.getElementById('replaceBtn').textContent = '🔁 确认替换';
  document.getElementById('replaceModal').style.display = 'flex';
  setTimeout(() => document.getElementById('replaceNewName').focus(), 100);
}

function closeReplaceModal(e) {
  if (e && e.target !== e.currentTarget) return;
  document.getElementById('replaceModal').style.display = 'none';
}

async function doReplaceMember() {
  if (!currentTeam || !replaceMemberName) return;
  const btn = document.getElementById('replaceBtn');
  btn.disabled = true;
  btn.textContent = '⏳ 处理中...';
  
  try {
    const newName = document.getElementById('replaceNewName').value.trim() || undefined;
    const r = await fetch('/api/teams/'+currentTeam.id+'/replace-member', {
      method: 'POST',
      headers: {'Content-Type':'application/json'},
      body: JSON.stringify({ memberName: replaceMemberName, newName })
    });
    const data = await r.json();
    
    if (data.error) {
      document.getElementById('replaceResult').style.display = 'block';
      document.getElementById('replaceResult').innerHTML = '<div style="color:'+TV.err()+';padding:8px;background:'+TV.errBg()+';border-radius:6px">❌ '+esc(data.error)+'</div>';
      btn.disabled = false;
      btn.textContent = '🔁 确认替换';
      return;
    }
    
    document.getElementById('replaceResult').style.display = 'block';
    document.getElementById('replaceResult').innerHTML = 
      '<div style="background:'+TV.okBg()+';border:1px solid '+TV.ok()+';border-radius:8px;padding:12px">'+
      '<div style="color:'+TV.ok()+';font-weight:bold;margin-bottom:8px">✅ 替换成功</div>'+
      '<div style="font-size:13px;color:'+TV.text()+'">'+
      '<div>旧成员: <span style="color:'+TV.err()+';text-decoration:line-through">'+esc(data.oldMember.name)+'</span> → 已标记为 inactive</div>'+
      '<div>新成员: <span style="color:'+TV.ok()+';font-weight:bold">'+esc(data.newMember.name)+'</span></div>'+
      '<div style="margin-top:6px">恢复上下文: '+data.recoveryPrompt.length+' 字</div>'+
      '</div>'+
      '<div style="color:'+TV.warn()+';font-size:12px;margin-top:8px">⚠️ 请让 Lead 用 spawn 拉起新队友 '+esc(data.newMember.name)+'</div>'+
      '<button class="btn" style="margin-top:8px;font-size:11px" onclick="previewRecovery(\''+esc(data.newMember.name)+'\')">📋 查看恢复上下文</button>'+
      '</div>';
    
    btn.textContent = '✅ 已完成';
    showToast(replaceMemberName + ' → ' + data.newMember.name + ' 替换完成');
    
    // Refresh data
    delete teamDetails[currentTeam.id];
    await refreshTeams();
    renderMembers();
  } catch (e) {
    document.getElementById('replaceResult').style.display = 'block';
    document.getElementById('replaceResult').innerHTML = '<div style="color:'+TV.err()+';padding:8px;background:'+TV.errBg()+';border-radius:6px">❌ '+esc(e.message)+'</div>';
    btn.disabled = false;
    btn.textContent = '🔁 确认替换';
  }
}

// ========== Recovery Preview ==========
function closeRecoveryModal(e) {
  if (e && e.target !== e.currentTarget) return;
  document.getElementById('recoveryModal').style.display = 'none';
}

async function previewRecovery(memberName) {
  if (!currentTeam) return;
  try {
    const r = await fetch('/api/teams/'+currentTeam.id+'/recovery/'+encodeURIComponent(memberName));
    const data = await r.json();
    if (data.error) { showToast('❌ ' + data.error); return; }
    document.getElementById('recoveryContent').textContent = data.recoveryPrompt;
    document.getElementById('recoveryModal').style.display = 'flex';
  } catch (e) {
    showToast('❌ ' + e.message);
  }
}

function copyRecoveryPrompt() {
  const text = document.getElementById('recoveryContent').textContent;
  copyText(text);
}

// ========== Member Recovery (new multi-step flow) ==========
let recoverMemberName = null;
let recoverCompressedSummary = null;

async function updateLeadSession() {
  if (!currentTeam) return;
  const input = document.getElementById('newLeadSessionInput');
  const newId = (input.value || '').trim();
  if (!newId) { showToast('❌ 请输入新的 Session ID'); return; }
  try {
    const r = await fetch('/api/teams/' + currentTeam.id + '/update-lead-session', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ newSessionId: newId }),
    });
    const data = await r.json();
    if (data.error) { showToast('❌ ' + data.error); return; }
    showToast('✅ Lead Session ID 已更新');
    input.value = '';
    input.style.borderColor = TV.ok();
    // Refresh
    delete teamDetails[currentTeam.id];
    await refreshTeams();
  } catch (e) {
    showToast('❌ ' + e.message);
  }
}

function closeRecoverModal(e) {
  if (e && e.target !== e.currentTarget) return;
  document.getElementById('recoverModal').style.display = 'none';
  recoverMemberName = null;
  recoverCompressedSummary = null;
}

async function openRecoverModal(memberName) {
  if (!currentTeam) return;
  recoverMemberName = memberName;
  recoverCompressedSummary = null;

  const body = document.getElementById('recoverBody');
  const actions = document.getElementById('recoverActions');
  document.getElementById('recoverTitle').textContent = '🔄 恢复 ' + memberName;

  // Step 1: Analyzing
  body.innerHTML = '<div style="text-align:center;padding:20px"><div class="recover-spinner"></div><p style="color:'+TV.dim()+';margin-top:10px">正在分析上下文大小...</p></div>';
  actions.innerHTML = '<button class="btn" onclick="closeRecoverModal()">取消</button>';
  document.getElementById('recoverModal').style.display = 'flex';

  try {
    const r = await fetch('/api/teams/' + currentTeam.id + '/recover/' + encodeURIComponent(memberName) + '/analyze');
    const data = await r.json();
    if (data.error) {
      body.innerHTML = '<div style="color:'+TV.err()+';padding:12px;background:'+TV.errBg()+';border-radius:8px">❌ ' + esc(data.error) + '</div>';
      actions.innerHTML = '<button class="btn" onclick="closeRecoverModal()">关闭</button>';
      return;
    }

    if (data.needsCompression) {
      // Step 2a: Needs compression
      showRecoverNeedsCompress(data);
    } else {
      // Step 2b: Short context, direct confirm
      showRecoverDirectConfirm(data);
    }
  } catch (e) {
    body.innerHTML = '<div style="color:'+TV.err()+';padding:12px;background:'+TV.errBg()+';border-radius:8px">❌ ' + esc(e.message) + '</div>';
    actions.innerHTML = '<button class="btn" onclick="closeRecoverModal()">关闭</button>';
  }
}

function showRecoverDirectConfirm(data) {
  const body = document.getElementById('recoverBody');
  const actions = document.getElementById('recoverActions');

  body.innerHTML =
    '<div style="background:'+TV.okBg()+';border:1px solid '+TV.ok()+';border-radius:8px;padding:14px;margin-bottom:12px">' +
    '<div style="color:'+TV.ok()+';font-weight:bold;margin-bottom:8px">✅ 上下文大小正常，无需压缩</div>' +
    '<div style="color:'+TV.text()+';font-size:13px">' +
    '<div>成员: <b>' + esc(data.memberName) + '</b> (' + esc(data.agentType || 'agent') + ')</div>' +
    '<div>上下文: ' + data.charCount + ' 字符 / ' + data.lineCount + ' 行</div>' +
    '<div>阈值: ' + data.threshold + ' 字符</div>' +
    '</div></div>' +
    '<p style="color:'+TV.dim()+';font-size:13px">点击确认后将：</p>' +
    '<ul style="color:'+TV.dim()+';font-size:12px;margin:6px 0 0 16px;padding:0">' +
    '<li>标记旧队友为 inactive</li>' +
    '<li>将完整恢复上下文写入 inbox</li>' +
    '<li>新 Claude 进程启动后自动读取</li></ul>';

  actions.innerHTML =
    '<button class="btn" onclick="closeRecoverModal()">取消</button>' +
    '<button class="btn" style="background:'+TV.ok()+';color:#fff" onclick="executeRecover(\'full\')">✅ 确认恢复</button>';
}

function showRecoverNeedsCompress(data) {
  const body = document.getElementById('recoverBody');
  const actions = document.getElementById('recoverActions');

  body.innerHTML =
    '<div style="background:'+TV.warnBg()+';border:1px solid '+TV.warn()+';border-radius:8px;padding:14px;margin-bottom:12px">' +
    '<div style="color:'+TV.warn()+';font-weight:bold;margin-bottom:8px">⚠️ 上下文较长，建议 AI 压缩</div>' +
    '<div style="color:'+TV.text()+';font-size:13px">' +
    '<div>成员: <b>' + esc(data.memberName) + '</b> (' + esc(data.agentType || 'agent') + ')</div>' +
    '<div>上下文: <span style="color:'+TV.err()+'">' + data.charCount + '</span> 字符 / ' + data.lineCount + ' 行</div>' +
    '<div>阈值: ' + data.threshold + ' 字符（超出 ' + (data.charCount - data.threshold) + '）</div>' +
    '</div></div>' +
    '<p style="color:'+TV.dim()+';font-size:13px">选择恢复方式：</p>' +
    '<div style="display:flex;flex-direction:column;gap:8px;margin-top:8px">' +
    '<button class="btn recover-option-btn" style="text-align:left;padding:10px 14px;background:'+TV.infoBg()+';border-color:'+TV.info()+'" onclick="startCompress()">' +
    '<div style="color:'+TV.info()+';font-weight:bold">🤖 AI 压缩（推荐）</div>' +
    '<div style="color:'+TV.muted()+';font-size:11px;margin-top:2px">调用 AI 将上下文压缩为精炼摘要，保留关键信息</div></button>' +
    '<button class="btn recover-option-btn" style="text-align:left;padding:10px 14px;background:'+TV.warnBg()+';border-color:'+TV.warn()+'" onclick="executeRecover(\'truncated\')">' +
    '<div style="color:'+TV.warn()+';font-weight:bold">✂️ 截取前 30%</div>' +
    '<div style="color:'+TV.muted()+';font-size:11px;margin-top:2px">不调用 AI，直接截取前 30% 上下文 + 提示完整文件路径</div></button>' +
    '<button class="btn recover-option-btn" style="text-align:left;padding:10px 14px;background:'+TV.okBg()+';border-color:'+TV.ok()+'" onclick="executeRecover(\'full\')">' +
    '<div style="color:'+TV.ok()+';font-weight:bold">📄 全量投喂</div>' +
    '<div style="color:'+TV.muted()+';font-size:11px;margin-top:2px">不压缩，直接将完整上下文写入 inbox（可能较长）</div></button>' +
    '</div>';

  actions.innerHTML = '<button class="btn" onclick="closeRecoverModal()">取消</button>';
}

async function startCompress() {
  if (!currentTeam || !recoverMemberName) return;
  const body = document.getElementById('recoverBody');
  const actions = document.getElementById('recoverActions');

  body.innerHTML =
    '<div style="text-align:center;padding:30px">' +
    '<div class="recover-spinner"></div>' +
    '<p style="color:'+TV.info()+';margin-top:12px;font-weight:bold">🤖 AI 压缩中...</p>' +
    '<p style="color:'+TV.muted()+';font-size:12px">正在调用 AI 压缩上下文，请稍候</p></div>';
  actions.innerHTML = '<button class="btn" onclick="closeRecoverModal()">取消</button>';

  try {
    const r = await fetch('/api/teams/' + currentTeam.id + '/recover/' + encodeURIComponent(recoverMemberName) + '/compress', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    const data = await r.json();

    if (data.error) {
      showCompressFailed(data.error, data.hint || '');
      return;
    }

    recoverCompressedSummary = data.summary;
    showCompressSuccess(data);
  } catch (e) {
    showCompressFailed(e.message, '');
  }
}

function showCompressSuccess(data) {
  const body = document.getElementById('recoverBody');
  const actions = document.getElementById('recoverActions');

  body.innerHTML =
    '<div style="background:'+TV.infoBg()+';border:1px solid '+TV.info()+';border-radius:8px;padding:14px;margin-bottom:12px">' +
    '<div style="color:'+TV.info()+';font-weight:bold;margin-bottom:8px">✅ 压缩完成</div>' +
    '<div style="color:'+TV.text()+';font-size:13px">' +
    '<div>原始: ' + data.originalChars + ' 字符 → 压缩后: ' + data.compressedChars + ' 字符 (' + data.ratio + ')</div>' +
    '</div></div>' +
    '<div style="max-height:200px;overflow-y:auto;background:'+TV.infoBg()+';border-radius:8px;padding:10px;margin-bottom:10px">' +
    '<div style="color:'+TV.muted()+';font-size:11px;margin-bottom:6px">压缩摘要预览：</div>' +
    '<pre style="color:'+TV.text()+';font-size:11px;white-space:pre-wrap;margin:0">' + esc(data.summary.slice(0, 1500)) + (data.summary.length > 1500 ? '\n...' : '') + '</pre></div>' +
    '<p style="color:'+TV.dim()+';font-size:13px">确认使用压缩后的上下文恢复队友？原始上下文已保存。</p>';

  actions.innerHTML =
    '<button class="btn" onclick="closeRecoverModal()">取消</button>' +
    '<button class="btn" style="background:'+TV.info()+';color:#fff" onclick="executeRecover(\'compressed\')">✅ 确认恢复</button>';
}

function showCompressFailed(error, hint) {
  const body = document.getElementById('recoverBody');
  const actions = document.getElementById('recoverActions');

  body.innerHTML =
    '<div style="background:'+TV.errBg()+';border:1px solid '+TV.err()+';border-radius:8px;padding:14px;margin-bottom:12px">' +
    '<div style="color:'+TV.err()+';font-weight:bold;margin-bottom:8px">❌ AI 压缩失败</div>' +
    '<div style="color:'+TV.text()+';font-size:13px">' + esc(error) + '</div>' +
    (hint ? '<div style="color:'+TV.muted()+';font-size:11px;margin-top:4px">💡 ' + esc(hint) + '</div>' : '') +
    '</div>' +
    '<p style="color:'+TV.dim()+';font-size:13px">请选择备选方案：</p>';

  actions.innerHTML =
    '<button class="btn" onclick="closeRecoverModal()">取消</button>' +
    '<button class="btn" style="background:'+TV.info()+';color:#fff" onclick="startCompress()">🔄 重试压缩</button>' +
    '<button class="btn" style="background:'+TV.warn()+';color:#fff" onclick="executeRecover(\'truncated\')">✂️ 使用前 30%</button>';
}

async function executeRecover(mode) {
  if (!currentTeam || !recoverMemberName) return;
  const body = document.getElementById('recoverBody');
  const actions = document.getElementById('recoverActions');

  body.innerHTML =
    '<div style="text-align:center;padding:20px">' +
    '<div class="recover-spinner"></div>' +
    '<p style="color:'+TV.dim()+';margin-top:10px">正在执行恢复...</p></div>';
  actions.innerHTML = '';

  try {
    const payload = { mode };
    if (mode === 'compressed' && recoverCompressedSummary) {
      payload.compressedSummary = recoverCompressedSummary;
    }

    const r = await fetch('/api/teams/' + currentTeam.id + '/recover/' + encodeURIComponent(recoverMemberName) + '/execute', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const data = await r.json();

    if (data.error) {
      body.innerHTML = '<div style="color:'+TV.err()+';padding:12px;background:'+TV.errBg()+';border-radius:8px">❌ ' + esc(data.error) + '</div>';
      actions.innerHTML = '<button class="btn" onclick="closeRecoverModal()">关闭</button>';
      return;
    }

    const modeLabel = mode === 'compressed' ? 'AI 压缩' : mode === 'truncated' ? '前 30% 截取' : '全量';
    const isLead = data.isLead;
    const resumeCmd = data.leadSessionId ? 'claude --resume ' + data.leadSessionId : 'claude';
    const newCmd = 'claude';
    body.innerHTML =
      '<div style="background:'+TV.okBg()+';border:1px solid '+TV.ok()+';border-radius:8px;padding:14px">' +
      '<div style="color:'+TV.ok()+';font-weight:bold;margin-bottom:8px">✅ 恢复成功</div>' +
      '<div style="color:'+TV.text()+';font-size:13px">' +
      '<div>成员: <b>' + esc(data.member) + '</b></div>' +
      '<div>模式: ' + esc(modeLabel) + '</div>' +
      '<div>恢复 Prompt: ' + data.promptLength + ' 字符</div>' +
      '</div>' +
      (isLead
        ? '<div style="margin-top:12px">' +
          '<div style="color:'+TV.warn()+';font-size:12px;font-weight:bold;margin-bottom:8px">⚠️ 恢复上下文已写入 inbox，请选择启动方式：</div>' +

          // Option 1: Resume
          '<div style="background:'+TV.panelBg()+';border:1px solid '+TV.border()+';border-radius:8px;padding:10px;margin-bottom:8px">' +
          '<div style="color:'+TV.text()+';font-size:12px;font-weight:bold;margin-bottom:4px">方式一：恢复旧 Session（推荐）</div>' +
          '<div style="color:'+TV.dim()+';font-size:11px;margin-bottom:6px">适用于 Lead 进程意外退出但 session 未损坏的情况</div>' +
          '<div style="background:'+TV.bg()+';border:1px solid '+TV.border()+';border-radius:6px;padding:8px 12px;font-family:monospace;font-size:13px;color:'+TV.text()+';user-select:all;cursor:pointer" onclick="navigator.clipboard.writeText(this.textContent);showToast(\'📋 已复制命令\')" title="点击复制">' + esc(resumeCmd) + '</div>' +
          '</div>' +

          // Option 2: New session
          '<div style="background:'+TV.panelBg()+';border:1px solid '+TV.border()+';border-radius:8px;padding:10px">' +
          '<div style="color:'+TV.text()+';font-size:12px;font-weight:bold;margin-bottom:4px">方式二：新建 Session</div>' +
          '<div style="color:'+TV.dim()+';font-size:11px;margin-bottom:6px">适用于 API 500 / session 损坏等无法恢复的情况。启动后需将新 session ID 更新到 config</div>' +
          '<div style="background:'+TV.bg()+';border:1px solid '+TV.border()+';border-radius:6px;padding:8px 12px;font-family:monospace;font-size:13px;color:'+TV.text()+';user-select:all;cursor:pointer" onclick="navigator.clipboard.writeText(this.textContent);showToast(\'📋 已复制命令\')" title="点击复制">' + esc(newCmd) + '</div>' +
          '<div style="margin-top:8px"><label style="color:'+TV.dim()+';font-size:11px">新 Session ID：</label>' +
          '<div style="display:flex;gap:6px;margin-top:4px">' +
          '<input id="newLeadSessionInput" style="flex:1;font-size:12px;font-family:monospace;padding:4px 8px;background:'+TV.bg()+';border:1px solid '+TV.border()+';border-radius:4px;color:'+TV.text()+'" placeholder="粘贴新的 session ID...">' +
          '<button class="btn" style="font-size:11px;padding:2px 10px;background:'+TV.ok()+'22;border-color:'+TV.ok()+';color:'+TV.ok()+'" onclick="updateLeadSession()">更新</button>' +
          '</div></div>' +
          '</div>' +

          '<div style="color:'+TV.dim()+';font-size:11px;margin-top:8px">💡 Lead 启动后会自动读取 inbox 中的恢复上下文继续工作。</div>' +
          '</div>'
        : '<div style="color:'+TV.warn()+';font-size:12px;margin-top:10px">⚠️ 恢复上下文已写入 inbox。请在终端中重新启动该队友的 Claude 进程，新进程会自动读取恢复上下文继续工作。</div>') +
      '</div>';

    actions.innerHTML = '<button class="btn" style="background:'+TV.ok()+';color:#fff" onclick="closeRecoverModal()">完成</button>';

    showToast('✅ ' + recoverMemberName + ' 恢复上下文已写入');

    // Refresh data
    delete teamDetails[currentTeam.id];
    delete teamTimelines[currentTeam.id];
    await refreshTeams();
    if (gridMode) refreshGridPanels();
    else renderMembers();
  } catch (e) {
    body.innerHTML = '<div style="color:'+TV.err()+';padding:12px;background:'+TV.errBg()+';border-radius:8px">❌ ' + esc(e.message) + '</div>';
    actions.innerHTML = '<button class="btn" onclick="closeRecoverModal()">关闭</button>';
  }
}

// ========== Recover via Lead (send message to team-lead) ==========
async function recoverMemberViaLead(memberName) {
  if (!currentTeam) return;
  const h = getHealth(currentTeam.id);
  if (!h.alive) { showToast('⚠️ Team 未运行，无法通过 Lead 恢复'); return; }

  const msg = '[OPERATOR] 队友 ' + memberName + ' 可能已经挂掉或无响应。请你检查该队友的状态，如果确认不可用，请重新 spawn 一个新的队友来替代 ' + memberName + '，继承其之前的工作任务和上下文。';

  showToast('📤 正在通知 Lead 恢复 ' + memberName + '...');
  await doSendMsg(currentTeam.id, 'team-lead', msg, null, '🔄 恢复 ' + memberName);
}

async function recoverAllViaLead() {
  if (!currentTeam) return;
  const h = getHealth(currentTeam.id);
  if (!h.alive) { showToast('⚠️ Team 未运行，无法通过 Lead 恢复'); return; }

  const detail = teamDetails[currentTeam.id];
  const members = detail?.members?.filter(m => m.name !== 'team-lead' && m.isActive !== false) || [];
  if (!members.length) { showToast('⚠️ 没有可恢复的队友'); return; }

  const names = members.map(m => m.name).join('、');
  const msg = '[OPERATOR] 请检查所有队友的状态。以下队友可能需要恢复：' + names + '。对于每个无响应或已挂掉的队友，请重新 spawn 新的替代者继承其工作。请逐个检查并汇报处理结果。';

  showToast('📤 正在通知 Lead 一键恢复所有队友...');
  await doSendMsg(currentTeam.id, 'team-lead', msg, null, '🔄 一键恢复全部队友');
}

// ========== Recover Lead (fallback when lead is down) ==========
function recoverLead() {
  if (!currentTeam) return;
  // Find lead member name
  const detail = teamDetails[currentTeam.id];
  const leadMember = detail?.members?.find(m => m.name === 'team-lead' || m.agentType === 'team-lead');
  const leadName = leadMember ? leadMember.name : 'team-lead';
  openRecoverModal(leadName);
}

// ========== Archive & Search & Batch & Delete ==========

// Archive view toggle
function switchArchiveView(archived) {
  showArchived = archived;
  exitBatchMode();
  document.getElementById('tabActive').classList.toggle('active', !archived);
  document.getElementById('tabArchived').classList.toggle('active', archived);
  // Show correct batch button
  document.getElementById('batchArchiveBtn').style.display = archived ? 'none' : '';
  document.getElementById('batchUnarchiveBtn').style.display = archived ? '' : 'none';
  refreshTeams().then(() => { checkAllHealth().then(() => renderTeams()); });
}

// Batch mode
function enterBatchMode() {
  batchMode = true;
  batchSelected.clear();
  document.getElementById('batchBar').style.display = 'flex';
  renderTeams();
}
function exitBatchMode() {
  batchMode = false;
  batchSelected.clear();
  document.getElementById('batchBar').style.display = 'none';
  renderTeams();
}
function toggleBatchSelect(id) {
  if (batchSelected.has(id)) batchSelected.delete(id);
  else batchSelected.add(id);
  if (!batchMode) enterBatchMode();
  document.getElementById('batchSelectedCount').textContent = batchSelected.size;
  renderTeams();
}
async function doBatchArchive() {
  if (!batchSelected.size) return;
  const ids = Array.from(batchSelected);
  await fetch('/api/teams/batch/archive', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ids }) });
  showToast('📦 已归档 ' + ids.length + ' 个 Team');
  exitBatchMode();
  await refreshTeams();
  await refreshArchivedCount();
}
async function doBatchUnarchive() {
  if (!batchSelected.size) return;
  const ids = Array.from(batchSelected);
  await fetch('/api/teams/batch/unarchive', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ids }) });
  showToast('📋 已恢复 ' + ids.length + ' 个 Team');
  exitBatchMode();
  await refreshTeams();
  await refreshArchivedCount();
}

// Team context menu (right-click)
function showTeamContextMenu(e, id) {
  // Remove existing menu
  const old = document.getElementById('teamCtxMenu');
  if (old) old.remove();

  const t = teams.find(x => x.id === id);
  const menu = document.createElement('div');
  menu.id = 'teamCtxMenu';
  menu.style.cssText = 'position:fixed;z-index:300;background:'+TV.cardBg()+';border:1px solid '+TV.border()+';border-radius:8px;padding:4px 0;min-width:160px;box-shadow:0 4px 16px rgba(0,0,0,0.5);left:'+e.clientX+'px;top:'+e.clientY+'px';

  const items = [];
  items.push({ icon: '✏️', text: '重命名', fn: 'openRename(\''+id+'\')' });
  if (showArchived) {
    items.push({ icon: '📋', text: '恢复到侧边栏', fn: 'archiveTeam(\''+id+'\',false)' });
  } else {
    items.push({ icon: '📦', text: '归档', fn: 'archiveTeam(\''+id+'\',true)' });
  }
  items.push({ icon: '☑️', text: '批量选择', fn: 'toggleBatchSelect(\''+id+'\')' });
  items.push({ icon: '🗑️', text: '删除', fn: 'openDeleteModal(\''+id+'\')', danger: true });

  menu.innerHTML = items.map(it =>
    '<div style="padding:8px 14px;cursor:pointer;font-size:12px;color:'+(it.danger?'#f85149':'#ccc')+';display:flex;align-items:center;gap:8px" '+
    'onmouseover="this.style.background=\'#2a2a4e\'" onmouseout="this.style.background=\'transparent\'" '+
    'onclick="event.stopPropagation();document.getElementById(\'teamCtxMenu\').remove();'+it.fn+'">'+
    '<span>'+it.icon+'</span><span>'+it.text+'</span></div>'
  ).join('');

  document.body.appendChild(menu);
  // Close on click outside
  setTimeout(() => {
    document.addEventListener('click', function closeCtx() {
      const m = document.getElementById('teamCtxMenu');
      if (m) m.remove();
      document.removeEventListener('click', closeCtx);
    });
  }, 50);
}

// Archive single team
async function archiveTeam(id, archive) {
  showToast(archive ? '📦 归档中...' : '📋 恢复中...', 1500);
  const url = '/api/teams/' + id + (archive ? '/archive' : '/unarchive');
  await fetch(url, { method: 'POST' });
  showToast(archive ? '📦 已归档' : '📋 已恢复到侧边栏');
  await refreshTeams();
  await refreshArchivedCount();
}

// Search
function setSearchMode(mode) {
  searchMode = mode;
  document.getElementById('searchModeName').classList.toggle('active', mode === 'name');
  document.getElementById('searchModeContent').classList.toggle('active', mode === 'content');
  onSearchInput();
}
function onSearchInput() {
  clearTimeout(searchTimer);
  const q = document.getElementById('searchInput').value.trim();
  if (!q) { clearSearch(); return; }
  searchTimer = setTimeout(() => doSearch(q), 300);
}
async function doSearch(q) {
  try {
    const r = await fetch('/api/teams/search?q=' + encodeURIComponent(q) + '&mode=' + searchMode);
    const results = await r.json();
    const el = document.getElementById('searchResults');
    if (!results.length) {
      el.innerHTML = '<div style="padding:12px;color:'+TV.dim()+';font-size:12px;text-align:center">没有找到匹配的 Team</div>';
      el.style.display = 'block';
      return;
    }
    el.innerHTML = results.map(r => {
      const name = r.customName || r.name;
      const archivedBadge = r.archived ? '<span class="sr-badge archived">已归档</span>' : '';
      const snippet = r.snippet ? '<div class="sr-snippet">' + esc(r.snippet) + '</div>' : '';
      return '<div class="search-result-item" onclick="jumpToTeam(\''+esc(r.id)+'\','+r.archived+')">'+
        '<div class="sr-name">' + esc(name) + archivedBadge + '</div>' +
        (r.customName ? '<div style="font-size:10px;color:'+TV.dim()+'">' + esc(r.id) + '</div>' : '') +
        snippet + '</div>';
    }).join('');
    el.style.display = 'block';
  } catch (e) {}
}
function clearSearch() {
  document.getElementById('searchInput').value = '';
  document.getElementById('searchResults').style.display = 'none';
}
async function jumpToTeam(id, isArchived) {
  clearSearch();
  if (isArchived !== showArchived) {
    await switchArchiveView(isArchived);
  }
  selectTeam(id);
}

// Delete team
function openDeleteModal(id) {
  deleteTargetId = id;
  const t = teams.find(x => x.id === id);
  const name = t ? (t.customName || t.name) : id;
  document.getElementById('deleteTeamName').textContent = name;
  document.getElementById('deleteTeamId').textContent = id;
  document.getElementById('deleteTeamInfo').textContent = '成员: ' + (t?.memberCount || '?') + ' · 消息: ' + (t?.msgCount || 0);
  document.getElementById('deleteConfirmInput').value = '';
  document.getElementById('deleteConfirmInput').placeholder = '请输入上方 Team ID 确认';
  document.getElementById('deleteConfirmBtn').disabled = true;
  document.getElementById('deleteConfirmHint').textContent = '';
  document.getElementById('deleteModal').style.display = 'flex';
  setTimeout(() => document.getElementById('deleteConfirmInput').focus(), 100);
}
function closeDeleteModal(e) {
  if (e && e.target !== e.currentTarget) return;
  document.getElementById('deleteModal').style.display = 'none';
  deleteTargetId = null;
}
function copyDeleteTeamId() {
  if (deleteTargetId) {
    copyText(deleteTargetId);
  }
}
function checkDeleteConfirm() {
  const val = document.getElementById('deleteConfirmInput').value.trim();
  const hint = document.getElementById('deleteConfirmHint');
  if (!val) {
    hint.textContent = '';
    document.getElementById('deleteConfirmBtn').disabled = true;
  } else if (val === deleteTargetId) {
    hint.textContent = '✅ ID 匹配';
    hint.style.color = 'var(--green)';
    document.getElementById('deleteConfirmBtn').disabled = false;
  } else {
    hint.textContent = '❌ ID 不匹配，请检查输入';
    hint.style.color = 'var(--red)';
    document.getElementById('deleteConfirmBtn').disabled = true;
  }
}
async function doDeleteTeam() {
  if (!deleteTargetId) return;
  const btn = document.getElementById('deleteConfirmBtn');
  btn.disabled = true;
  btn.textContent = '删除中...';
  try {
    const r = await fetch('/api/teams/' + deleteTargetId, { method: 'DELETE' });
    const data = await r.json();
    if (data.ok) {
      showToast('🗑️ 已永久删除 ' + deleteTargetId);
      if (currentTeam?.id === deleteTargetId) {
        currentTeam = null;
        currentMember = null;
        document.getElementById('membersList').innerHTML = '<div class="empty-state"><p>选择一个 Team</p></div>';
        document.getElementById('messagesArea').innerHTML = '<div class="empty-state"><div class="icon">💬</div><p>选择成员查看对话记录</p></div>';
      }
    } else {
      showToast('❌ 删除失败: ' + (data.error || '未知错误'), 5000);
    }
  } catch (e) {
    showToast('❌ 删除失败: ' + e.message, 5000);
  }
  closeDeleteModal();
  btn.textContent = '🗑️ 永久删除';
  await refreshTeams();
  await refreshArchivedCount();
}

init();
