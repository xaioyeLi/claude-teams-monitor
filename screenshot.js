const puppeteer = require('puppeteer');
const path = require('path');

const pages = [
  { name: 'teams-dashboard', url: 'http://localhost:3456/', wait: 3000 },
  { name: 'sessions-page', url: 'http://localhost:3456/sessions', wait: 3000 },
];

(async () => {
  const browser = await puppeteer.launch({
    headless: 'new',
    args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-gpu']
  });

  for (const p of pages) {
    const page = await browser.newPage();
    await page.setViewport({ width: 1400, height: 900 });
    await page.goto(p.url, { waitUntil: 'networkidle2', timeout: 15000 });
    await new Promise(r => setTimeout(r, p.wait));
    await page.screenshot({
      path: path.join(__dirname, 'docs', 'screenshots', p.name + '.png'),
      fullPage: true
    });
    console.log('Captured:', p.name);
    await page.close();
  }

  await browser.close();
  console.log('Done');
})();
