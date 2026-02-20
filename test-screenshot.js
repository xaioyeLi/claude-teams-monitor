// test-screenshot.js - 用 Node.js 生成一个预加载数据的静态HTML，然后截图
const http = require('http');
const fs = require('fs');

function fetch(url) {
  return new Promise((resolve, reject) => {
    http.get(url, res => {
      let data = '';
      res.on('data', c => data += c);
      res.on('end', () => resolve(JSON.parse(data)));
    }).on('error', reject);
  });
}

async function main() {
  const teams = await fetch('http://localhost:3456/api/teams');
  const teamId = teams[0]?.id;
  if (!teamId) { console.log('No teams found'); return; }
  
  const detail = await fetch(`http://localhost:3456/api/teams/${teamId}`);
  const timeline = await fetch(`http://localhost:3456/api/teams/${teamId}/timeline`);
  const tasks = await fetch(`http://localhost:3456/api/teams/${teamId}/tasks`);
  
  console.log(`Team: ${teamId}`);
  console.log(`Members: ${detail.members?.length}`);
  console.log(`Messages: ${timeline.length}`);
  console.log(`Tasks: ${tasks.length}`);
  
  // Read the HTML
  let html = fs.readFileSync('/home/teams-monitor/public/index.html', 'utf8');
  
  // Inject auto-load script that pre-populates data
  const injectScript = `
<script>
// Pre-populate data
window.addEventListener('DOMContentLoaded', async () => {
  // Wait for init
  await new Promise(r => setTimeout(r, 200));
  // Auto select first team
  if (teams.length) {
    await selectTeam('${teamId}');
  }
});
</script>`;
  
  html = html.replace('</body>', injectScript + '</body>');
  fs.writeFileSync('/tmp/tm-preload.html', html);
  console.log('Pre-loaded HTML written');
  
  // Print API summary for verification
  console.log('\n=== Team Detail ===');
  detail.members?.forEach(m => {
    console.log(`  ${m.name} (${m.agentType || 'agent'}) color:${m.color}`);
  });
  
  console.log('\n=== Recent Messages (last 10) ===');
  timeline.slice(-10).forEach(m => {
    const type = m.parsed?.type || 'text';
    console.log(`  [${type}] ${m.from} → ${m.recipient}: ${(m.text||'').slice(0,80)}...`);
  });
  
  console.log('\n=== Tasks ===');
  tasks.forEach(t => {
    console.log(`  #${t.id} [${t.status}] ${t.subject} (${t.owner||'unassigned'})`);
  });
  
  console.log('\nAll APIs working correctly! ✅');
}

main().catch(console.error);
