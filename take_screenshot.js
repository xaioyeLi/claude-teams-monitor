const puppeteer = require('puppeteer-core');
const path = require('path');
const fs = require('fs');
const http = require('http');

function checkServer(url) {
  return new Promise((resolve) => {
    http.get(url, (res) => resolve(res.statusCode === 200))
      .on('error', () => resolve(false));
  });
}

async function screenshotAll() {
  // Verify server is up
  const ok = await checkServer('http://127.0.0.1:3456/');
  if (!ok) { console.error('Server not reachable!'); process.exit(1); }
  console.log('Server OK, launching browser...');

  const browser = await puppeteer.launch({
    executablePath: '/usr/bin/chromium-browser',
    headless: 'new',
    args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage',
           '--disable-extensions', '--disable-background-networking'],
  });

  const pages = [
    ['http://127.0.0.1:3456/', 'docs/screenshots/dashboard.png'],
    ['http://127.0.0.1:3456/sessions', 'docs/screenshots/sessions.png'],
  ];

  try {
    for (const [url, out] of pages) {
      const outPath = path.resolve(__dirname, out);
      fs.mkdirSync(path.dirname(outPath), { recursive: true });
      const page = await browser.newPage();
      await page.setViewport({ width: 1400, height: 900 });
      await page.goto(url, { waitUntil: 'networkidle0', timeout: 20000 });
      await new Promise(r => setTimeout(r, 2000));
      await page.screenshot({ path: outPath });
      console.log(`Saved: ${outPath}`);
      await page.close();
    }
  } finally {
    await browser.close();
  }
}

screenshotAll().catch(e => { console.error(e); process.exit(1); });
